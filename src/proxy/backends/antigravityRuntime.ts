import { readAgProbe, ProbeFailure } from "./antigravityProbe"
import { AgGrammars } from "./antigravityGrammar"
import { AgPlugins } from "./antigravityPlugins"
import { AgNativeSessions, type AgNativeSnapshot } from "./antigravitySessions"
import { AgState } from "./antigravityState"
import { agNativeTools, agNativeAllowed } from "./antigravityNative"
import { agHookCommand, signalAgProcess } from "./antigravityProcess"
import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process"
import { promisify } from "node:util"
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdtemp, mkdir, realpath, rename, writeFile, readFile, rm } from "node:fs/promises"
import { readFileSync, statSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import { z } from "zod"
import { AgEventQueue, AntigravityError, classifyAgFailure, agMcpCatalog, availableAgTools, parallelAgTool, hasAgImages, agClientToolCallLimit, agPromptByteLimit, agSystemText, blocks, latestTypedRequest, renderAgPrompt, contractKey, exactHistoryKey, historyKey, sameAgLiveProcessContract, stable, type AgRequest, type AgMessage, type AgCall, type AgResult } from "./antigravityProtocol"
import { agHistoryLimits, planAgHistory, planAgSplit } from "./antigravityHistory"
import { AG_IMAGE_TOKENS, countAgImages, estimateAgTextTokens, estimateAgTokens } from "./antigravityTokens"
import { AgStepBudgetError, assertAgStep, fitAgStep, fitsAgStep, type AgStepChange, type AgStepObserver } from "./antigravityStepBudget"
import { renderAgColdTrim } from "./antigravityColdTrim"

import { AgSchemaCompiler, agSchemaError, agUpstreamSchema } from "./antigravitySchema"
import type { ValidateFunction } from "ajv"
import { AgAttachments } from "./antigravityAttachments"
import { AgPoolFailure } from "./antigravityProtocol"
import type { AntigravityOptions } from "../types"
export const AG_VALIDATED_CLI_VERSION = "1.5.27"

type AgToolReply = AgResult & { clientMessages?: AgMessage[]; mcpText?: string }
type AgPendingBatch = {
  readonly calls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }>
  readonly replies: Map<string, AgToolReply>
  mcpText?: string
}
function formatAgBatchReply(calls: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }>, results: ReadonlyArray<AgToolReply>): AgToolReply {
  return {
    type: "tool_result" as const,
    tool_use_id: "batch",
    content: JSON.stringify(results.map((result, index) => ({
      name: calls[index]!.name,
      input: calls[index]!.arguments,
      result: result.content,
      is_error: result.is_error ?? false,
      clientMessages: result.clientMessages,
    }))),
  }
}
/**
 * agy 1.5.17+ (including 1.5.27) returns at most ~10 KB of an MCP result to the model inline; anything larger goes
 * to a harness spill file under ~/.gemini that Meridian's tool policy (correctly) forbids, so the
 * model never sees the result. Envelopes above this many bytes are delivered through a file.
 */
export function agMcpInlineBytes(): number {
  const value = Number(process.env.MERIDIAN_AGY_MCP_INLINE_BYTES)
  return Number.isInteger(value) && value >= 1024 ? value : 8000
}
const AG_AGENT_SYSTEM_NOTE = "Supplied in full as your agent instructions."
const AG_MAX_AGENT_SYSTEM_BYTES = 600_000

export interface AgExchange {
  requestId: string; timestamp: number; durationMs: number; model: string; status: number; error?: string;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; conversationId?: string; continuation?: string;
}
const exchangeSchema = z.object({ conversationId: z.string().optional(), continuation: z.string().optional(), requestId: z.string(), timestamp: z.number(), durationMs: z.number(), model: z.string(), status: z.number(), error: z.string().optional(), inputTokens: z.number(), outputTokens: z.number(), cacheReadTokens: z.number() })
const nativeSchema = z.object({ runId: z.string(), name: z.string(), state: z.string(), timestamp: z.number() })
const quotaSchema = z.object({ command: z.object({ data: z.object({ groups: z.array(z.object({
  name: z.string(), buckets: z.array(z.object({ id: z.string(), window: z.string(), remaining_fraction: z.number().min(0).max(1), reset_time: z.string().optional() })),
})) }) }) })
export interface AgQuota { fetchedAt?: number; error?: string; windows: Array<{ type: string; group: string; utilization: number; readonly resetsAt: number | null }> }
const exec = promisify(execFile)
const envelope = z.object({
  event: z.string(), conversation_id: z.string().optional(),
  init: z.object({ agent: z.string().optional() }).optional(),
  step_update: z.object({ step_type: z.string().optional(), step_index: z.number().int().nonnegative().optional(), conversation_id: z.string().optional(), tool_name: z.string().optional(), state: z.string().optional(), text_delta: z.string().optional(), usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional(), cache_read_tokens: z.number().optional() }).optional(), tool_info: z.object({ name: z.string().optional(), output: z.string().optional(), error: z.object({ type: z.string().optional(), message: z.string().optional() }).optional() }).optional() }).optional(),
  result: z.object({ status: z.string(), conversation_id: z.string().optional(), error: z.string().optional(), denied_actions: z.array(z.unknown()).optional(), structured_output: z.unknown().optional() }).optional(),
})
const rpcSchema = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]).optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() })
const toolArguments = z.record(z.string(), z.unknown())
const toolParams = z.object({ name: z.string(), arguments: toolArguments.default({}) })
const batchParams = z.object({ calls: z.array(toolParams.extend({ arguments: toolArguments }).strict()).min(2).max(16) }).strict()
const policyAuditEntry = z.object({ name: z.string().max(200), serverName: z.string().max(200).optional(), toolName: z.string().max(200).optional(), allowed: z.boolean() })

function reply(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value))
}


export class AntigravityRun {
  readonly id = randomUUID()
  readonly queue = new AgEventQueue()
  readonly rpcSessions = new Set<string>()
  contract: string
  history: AgMessage[]
  busy = false
  delivered: AgCall[] = []
  child?: ChildProcessWithoutNullStreams
  private workspace?: string
  conversationId?: string
  continuation = "new"
  /** Usage of the latest parent model call in the active turn; see SPEC.md "Response usage". */
  latestUsage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }
  private completedSnapshot = false
  private attachments?: AgAttachments
  private readonly grammars: AgGrammars
  private readonly attachmentAbort = new AbortController()
  private stopped = false
  /** Aborted but not yet cleaned up: its process may still be shutting down. */
  get closing(): boolean { return this.stopped }
  private terminal = false
  private idle = false
  private outputBytes = 0
  readonly reusable: boolean
  private structuredText?: string
  private steps: string[] = []
  private stepIndex = 0
  private replayInputIndex?: number
  private replaySeenIndex = -1
  private replayFinalText = false
  private readonly replayMarker = "MERIDIAN_REPLAY_" + randomUUID().replaceAll("-", "")
  private replayText = ""
  private replayTextDecided = false
  private writtenTokens = 0
  private readonly agentSystem: string
  private toolSchemaFile?: string
  private readonly toolSchemaFiles = new Set<string>()
  private outputTokens = 0
  /** Latest applied parent report: its call's total tokens, writtenTokens when it arrived, and the held round it may not have read; see SPEC.md "Input and context budgets". */
  private report?: { total: number; writes: number; unread: number }
  /** Result tokens accepted since the latest applied report or stdin prompt. */
  private resultsSinceReport = 0
  private lastUsageIndex?: number
  private lastActivityIndex?: number
  /** agy received an input or tool-result batch, or produced output, after the latest reported call. */
  private activitySinceReport = false
  private primingUsage = { input: 0, output: 0, cache: 0 }
  private loadingAuditOffset = 0
  private loadingActionFrames: Array<{ stepIndex?: number; stepType: string; toolName: string; state: string }> = []
  private readonly loadingRejectedUnknownTools = new Set<string>()
  private get loadingHistory(): boolean { return this.stepIndex < this.steps.length - 1 }
  private get replayBlocksTools(): boolean { return this.steps.length > 1 && (this.loadingHistory || this.replayInputIndex === undefined) }
  historyUsage(): { input: number; output: number; cache: number } {
    const usage = this.primingUsage
    this.primingUsage = { input: 0, output: 0, cache: 0 }
    return usage
  }
  private readonly toolValidators = new Map<string, ValidateFunction>()
  private readonly outputValidator?: ValidateFunction
  private exited = false
  private cleaning?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private absoluteTimer?: ReturnType<typeof setTimeout>
  private pendingTimer?: ReturnType<typeof setTimeout>
  private killTimer?: ReturnType<typeof setTimeout>
  private readonly pending = new Map<string, { call: AgCall; resolve: (result: AgToolReply) => void; reject: (error: Error) => void; batch?: AgPendingBatch }>()
  private toolCalls = 0
  private readonly rpcCalls = new Map<string, { identity: string; result: Promise<AgToolReply> }>()
  private settledResolve!: () => void
  readonly settled = new Promise<void>(resolve => { this.settledResolve = resolve })
  constructor(readonly runtime: AntigravityRuntime, readonly request: AgRequest, private readonly restored?: AgNativeSnapshot) {
    this.grammars = new AgGrammars(request, this.attachmentAbort.signal)
    this.continuation = restored ? "restored" : "new"
    this.agentSystem = agSystemText(request)
    if (restored) this.conversationId = restored.conversationId
    this.writtenTokens = restored ? estimateAgTokens({ ...request, messages: request.messages.slice(0, restored.count) }, { inlineToolSchemas: runtime.options.inlineToolSchemas }).input_tokens : estimateAgTextTokens(this.agentSystem)
    this.reusable = runtime.options.reuseConversations !== false && !request.output_config?.format && !request.stop_sequences?.length
    this.history = request.messages
    this.contract = contractKey(request)
    const schemas = new AgSchemaCompiler()
    for (const tool of request.tools) this.toolValidators.set(tool.name, schemas.compile(tool.input_schema, `Tool ${tool.name}`))
    if (request.output_config?.format) this.outputValidator = schemas.compile(request.output_config.format.schema, "output_config.format.schema")
  }
  private get promptSuffix(): string {
    return this.runtime.options.allowNativeBrowser ? "\nFor browser work, invoke_subagent with TypeName browser and Workspace inherit. Its chrome_devtools MCP tools are enabled; ordinary self agents may not have that browser tool catalog." : ""
  }
  private framed(request: AgRequest): AgRequest {
    const reference = this.toolSchemaReference
    if (!this.agentSystem && !reference) return request
    return { ...request, system: [this.agentSystem ? AG_AGENT_SYSTEM_NOTE : undefined, reference].filter(Boolean).join("\n") }
  }
  private get toolSchemaReference(): string | undefined {
    return this.toolSchemaFile && `Meridian tool schema file (a Meridian attachment): ${JSON.stringify(this.toolSchemaFile)}`
  }
  /** Names-only mode: stage the exact MCP catalog for `request` as an attachment and return its prompt reference. */
  async stageToolSchemas(request: AgRequest): Promise<string | undefined> {
    this.toolSchemaFile = undefined
    if (this.runtime.options.inlineToolSchemas !== false || !this.runtime.options.allowToolBridge || !this.attachments) return undefined
    const { tools } = agMcpCatalog(request, this.runtime.options.inlineToolSchemas)
    if (!tools.length) return undefined
    this.toolSchemaFile = await this.attachments.addText("tool-schemas-" + this.id, JSON.stringify(tools, null, 2))
    this.toolSchemaFiles.add(this.toolSchemaFile)
    return this.toolSchemaReference
  }
  private plan(request: AgRequest, observe: AgStepObserver): string[] {
    const { historyLimits: limits, promptBytes } = this.runtime
    const contextTokens = limits.contextBudget(request.model)
    const native = agNativeTools(this.runtime.options)
    const remaining = contextTokens - (request.max_tokens ?? 8192) - 32
    if (remaining < 1) throw new AgStepBudgetError(0, "Output reserve exceeds the estimated Antigravity budget; reduce requested output")
    const maxTokens = Math.min(limits.stepTokens, remaining - (this.restored ? 0 : this.writtenTokens))
    if (maxTokens < 1) throw new AgStepBudgetError(Buffer.byteLength(this.agentSystem), "Antigravity client system instructions and output reserve exhaust the estimated context budget")
    const limit = { bytes: promptBytes, tokens: maxTokens }
    const render = (messages: AgMessage[]) => renderAgPrompt({ ...request, messages }, native, { continuation: this.restored !== undefined, inlineToolSchemas: this.runtime.options.inlineToolSchemas }) + this.promptSuffix
    const full = render(request.messages)
    if (fitsAgStep(full, limit)) {
      if (this.restored) this.checkContext(full, request.max_tokens)
      return [full]
    }
    if (this.restored) {
      const step = fitAgStep({ messages: request.messages, render, protect: latestTypedRequest(request.messages), limit, observe })?.prompt ?? assertAgStep(full, limit, true)
      this.checkContext(step, request.max_tokens)
      return [step]
    }
    if (limits.allowSplit && (limits.chunked || this.agentSystem) && !request.output_config?.format &&
      !this.runtime.options.allowNativeBrowser && !this.runtime.options.allowNativeSubagents) {
      const changes: AgStepChange[] = []
      try {
        const steps = planAgHistory(request, native, this.promptSuffix, limit.bytes, limits.maxSteps, limit.tokens, this.runtime.options.inlineToolSchemas, (change: AgStepChange) => changes.push(change), this.replayMarker)
        if (steps.reduce((sum, step) => sum + estimateAgTextTokens(step) + 32, this.writtenTokens) + (request.max_tokens ?? 8192) <= contextTokens) {
          changes.forEach(observe)
          return steps
        }
      } catch (error) {
        // A history plan can fail its byte/token guard with either the
        // step-budget subtype or the general request error. In both cases,
        // try the lossless current-request split before cold trimming.
        if (!(error instanceof AgStepBudgetError) && !(error instanceof AntigravityError)) throw error
        try {
          const split = planAgSplit(request, native, this.promptSuffix, limit.bytes, limits.maxSteps, limit.tokens, this.restored !== undefined, this.runtime.options.inlineToolSchemas, this.replayMarker)
          if (split.reduce((sum, step) => sum + estimateAgTextTokens(step) + 32, this.writtenTokens) + (request.max_tokens ?? 8192) <= contextTokens) {
            return split
          }
        } catch (splitError) {
          if (!(splitError instanceof AgStepBudgetError) && !(splitError instanceof AntigravityError)) throw splitError
        }
      }
    }
    // Keep the existing cold-window policy when only the context reserve, not
    // the input step limit, requires dropping old completed turns.
    const fit = fitsAgStep(full, { bytes: limit.bytes, tokens: limits.stepTokens })
      ? undefined
      : fitAgStep({ messages: request.messages, render, protect: latestTypedRequest(request.messages), limit, observe })
    if (fit) return [fit.prompt]
    const trimmed = renderAgColdTrim(request, native, this.promptSuffix, { ...limit, estimateTokens: estimateAgTextTokens, inlineToolSchemas: this.runtime.options.inlineToolSchemas })
    observe({ count: 1, before: Buffer.byteLength(full), after: Buffer.byteLength(trimmed) })
    return [assertAgStep(trimmed, limit)]
  }
  private contextFits(next: number, output?: number): boolean {
    const local = this.writtenTokens + this.outputTokens
    const observed = this.report ? this.report.total + this.writtenTokens - this.report.writes + this.report.unread : 0
    return Math.max(local, observed) + next + 32 + (output ?? 8192) <= this.runtime.historyLimits.contextBudget(this.request.model)
  }
  private checkContext(prompt: string, output?: number): void {
    if (!this.contextFits(estimateAgTextTokens(prompt), output)) throw new AgStepBudgetError(Buffer.byteLength(prompt), "prompt is too long: Antigravity cannot fit this input in the remaining budget; compact the conversation", false)
  }
  fitsContinuation(request: AgRequest): boolean {
    const delta = { ...this.framed(request), messages: request.messages.slice(this.history.length) }
    return this.contextFits(estimateAgTokens(delta, { continuation: true, inlineToolSchemas: this.runtime.options.inlineToolSchemas }, agNativeTools(this.runtime.options), this.promptSuffix).input_tokens, request.max_tokens)
  }
  private writeInput(prompt: string): void {
    this.writtenTokens += estimateAgTextTokens(prompt) + 32
    this.resultsSinceReport = 0
    this.activitySinceReport = true
    this.lastUsageIndex = undefined
    this.lastActivityIndex = undefined
    this.child!.stdin.write(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n")
  }
  private writeReplayStep(): void {
    const prompt = this.steps[this.stepIndex]!
    this.checkContext(prompt, this.request.max_tokens)
    this.writeInput(prompt)
    if (!this.loadingHistory && !this.reusable) this.child!.stdin.end()
  }
  private acceptReplayFrame(event: z.infer<typeof envelope>): boolean {
    const step = event.step_update
    const cid = step?.conversation_id ?? event.result?.conversation_id ?? event.conversation_id
    if (cid !== undefined && this.conversationId && cid !== this.conversationId) throw new Error("Antigravity changed conversation during history loading")
    const index = step?.step_index
    if (step?.step_type === "user_input") {
      if (index === undefined || index <= this.replaySeenIndex) return false
      if (this.replayInputIndex !== undefined) throw new Error("Antigravity emitted a second input marker during one history step")
      this.replayInputIndex = this.replaySeenIndex = index
      if (!this.loadingHistory) unlinkSync(join(this.workspace!, "history-loading"))
      return false
    }
    if (event.result && this.replayInputIndex === undefined) {
      if (event.result.status !== "SUCCESS" || event.result.error || event.result.denied_actions?.length) return true
      throw new Error("Antigravity completed a history step without observing its input marker")
    }
    if (!step) return true
    if (this.replayInputIndex === undefined || index === undefined || index <= this.replayInputIndex) return false
    this.replaySeenIndex = Math.max(this.replaySeenIndex, index)
    return true
  }
  private readLoadingAudit(): z.infer<typeof policyAuditEntry>[] | undefined {
    if (!this.workspace) return undefined
    try {
      const auditPath = join(this.workspace, "policy-audit.jsonl")
      if (statSync(auditPath).size >= 65536) return undefined
      return readFileSync(auditPath, "utf8").split("\n").filter(Boolean).map(line => policyAuditEntry.parse(JSON.parse(line)))
    } catch {
      return undefined
    }
  }
  private isDeniedLoadingAction(entries: z.infer<typeof policyAuditEntry>[] | undefined, toolName?: string): boolean {
    if (!entries || entries.some(entry => entry.allowed)) return false
    const stepEntries = entries.slice(this.loadingAuditOffset)
    if (toolName === undefined) return stepEntries.length > 0
    return Boolean(toolName) && stepEntries.some(entry =>
      !entry.allowed && (
        entry.name === toolName ||
        entry.toolName === toolName ||
        (entry.serverName && entry.toolName && (
          toolName === `mcp_${entry.serverName}_${entry.toolName}` ||
          toolName === `mcp__${entry.serverName}__${entry.toolName}`
        ))
      )
    )
  }
  private isRejectedUnknownLoadingTool(
    step: NonNullable<z.infer<typeof envelope>["step_update"]>,
    toolName: string,
  ): boolean {
    if (step.step_type !== "tool" || step.state !== "ERROR" || !toolName) return false
    if (step.tool_info?.output) return false
    if (step.tool_info?.name !== undefined && step.tool_info.name !== toolName) return false
    const err = step.tool_info?.error
    if (!err || err.type !== "TOOL_ERROR") return false
    return err.message === `unknown tool: ${JSON.stringify(toolName)} — check spelling`
  }
  private beginTurn(): void {
    clearTimeout(this.timer)
    clearTimeout(this.absoluteTimer)
    this.absoluteTimer = setTimeout(() => this.abort(new AntigravityError("Antigravity turn exceeded its absolute deadline", 504, "api_error")), this.runtime.turnMaxDurationMs)
    this.absoluteTimer.unref()
    this.resumeModelTimer()
  }
  private resumeModelTimer(): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.abort(new AntigravityError("Antigravity model phase timed out", 504, "api_error")), this.runtime.turnTimeoutMs)
    this.timer.unref()
  }
  private pauseModelTimer(): void {
    clearTimeout(this.timer)
  }
  async start(observe: AgStepObserver): Promise<void> {
    this.beginTurn()
    try {
      await this.grammars.prepare()
      this.workspace = this.restored?.workspace ?? await realpath(await mkdtemp(this.runtime.nativeSessions ? join(this.runtime.nativeSessions.directory, "conversation-") : join(tmpdir(), "meridian-agy-")))
      this.runtime.nativeSessions?.register(this.workspace)
      await mkdir(join(this.workspace, ".agents"), { recursive: true })
      const agent = this.agentSystem ? "meridian-" + createHash("sha256").update(this.agentSystem).digest("hex").slice(0, 16) : undefined
      if (agent) {
        const bytes = Buffer.byteLength(this.agentSystem)
        if (bytes > AG_MAX_AGENT_SYSTEM_BYTES) throw new AgStepBudgetError(bytes, "Antigravity client system instructions are " + bytes + " bytes; the limit is " + AG_MAX_AGENT_SYSTEM_BYTES + " bytes")
        const path = join(this.workspace, ".agents/agents", agent + ".md")
        await mkdir(join(this.workspace, ".agents/agents"), { recursive: true })
        await writeFile(path + ".tmp", `---\nname: ${agent}\ndescription: Meridian client instructions\nmainAgent: true\nsubagent: false\ninheritMcp: true\n---\n# ${agent}\n\n${this.agentSystem}\n`, { flag: "wx", mode: 0o600 })
        await rename(path + ".tmp", path)
      }
      const tools = [...this.request.tools, ...[parallelAgTool({ ...this.request, tool_choice: { type: "auto" } })].filter(tool => tool !== undefined)]
      this.attachments = new AgAttachments(this.workspace, this.attachmentAbort.signal, this.runtime.maxAttachmentBytes)
      await this.stageToolSchemas(this.request)
      const messages = await this.attachments.messages(this.request.messages.slice(this.restored?.count ?? 0))
      this.steps = this.plan(this.framed({ ...this.request, messages }), observe)
      if (this.steps.length > 1 && (JSON.stringify(this.request).includes(this.replayMarker) || JSON.stringify(messages).includes(this.replayMarker))) {
        throw new AntigravityError("Antigravity history acknowledgement conflicts with client data", 400, "invalid_request_error", undefined, false)
      }
      if (this.loadingHistory) await writeFile(join(this.workspace, "history-loading"), "", { mode: 0o600 })
      await writeFile(join(this.workspace, "policy-audit.jsonl"), "", { mode: 0o600 })
      const hookPath = join(this.workspace, "policy.cjs")
      // Permit client MCP dispatch, exact supplied image reads, or schema submission.
      await writeFile(hookPath, `let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{try{const p=JSON.parse(input);const t=p.toolCall;const a=t?.args;const fs=require('node:fs');const loading=fs.existsSync(${JSON.stringify(join(this.workspace, 'history-loading'))});const allowed=!loading&&((${agNativeAllowed.toString()})(t?.name,a,${JSON.stringify(agNativeTools(this.runtime.options))},${!!this.runtime.options.allowNativeBrowser},${!!this.runtime.options.allowNativeSubagents})||(t?.name==='call_mcp_tool'&&a?.ServerName==='meridian_client'&&${JSON.stringify(tools.map(t => t.name))}.includes(a?.ToolName))||(t?.name==='finish'&&${Boolean(this.request.output_config?.format)})||((t?.name==='view_file'||t?.name==='read_file')&&JSON.parse(fs.readFileSync(${JSON.stringify(join(this.workspace, 'attachment-paths.json'))},'utf8')).includes(t?.name==='read_file'?a?.Path:a?.AbsolutePath)));const audit=${JSON.stringify(join(this.workspace, 'policy-audit.jsonl'))};if(!fs.existsSync(audit)||fs.statSync(audit).size<65536)fs.appendFileSync(audit,JSON.stringify({name:t?.name,...(t?.name==='call_mcp_tool'?{...(typeof a?.ServerName==='string'?{serverName:a.ServerName}:{}),...(typeof a?.ToolName==='string'?{toolName:a.ToolName}:{})}:{}),allowed,conversationId:p.conversationId})+'\\n',{mode:384});console.log(JSON.stringify({decision:allowed?'allow':'deny',reason:loading?${JSON.stringify('History loading step: tools are disabled; reply only with ' + this.replayMarker)}:'Meridian restricts tools to client dispatch, supplied attachments, schema submission and operator-enabled native capabilities'}));}catch(e){console.log(JSON.stringify({decision:'deny',reason:'Invalid Meridian hook payload'}));}});`)
      await writeFile(join(this.workspace, ".agents/hooks.json"), JSON.stringify({ meridian_policy: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: agHookCommand(process.execPath, hookPath), timeout: 5 }] }] } }))
      await writeFile(join(this.workspace, ".agents/mcp_config.json"), JSON.stringify({ mcpServers: {
        meridian_client: { serverUrl: `${this.runtime.mcpUrl}/${this.id}` },
        ...(this.runtime.options.allowNativeBrowser ? { chrome_devtools: {
          command: this.runtime.options.browserMcpExecutable ?? "chrome-devtools-mcp",
          args: ["--headless", "--isolated", "--no-usage-statistics", "--no-performance-crux", "--filesystem-root", this.workspace],
        } } : {}),
      } }))
      if (this.stopped) { await this.cleanup(); return }
      const args = [...(this.restored ? ["--conversation", this.restored.conversationId] : ["--new-project"]), "--add-dir", this.workspace, "--input-format", "stream-json", "--model", this.request.model, "--output-format", "stream-json", "--print-timeout", `${Math.ceil(this.runtime.turnMaxDurationMs / 1000)}s`, "--disable-slash-commands", "--sandbox", ...(agent ? ["--agent", agent] : [])]
      if (this.request.output_config?.format) {
        const schemaPath = join(this.workspace, "output-schema.json")
        await writeFile(schemaPath, JSON.stringify(agUpstreamSchema(this.request.output_config.format.schema)))
        args.push("--json-schema", schemaPath)
      }
      if (this.request.output_config?.effort) args.push("--effort", this.request.output_config.effort)
      if (agNativeTools(this.runtime.options).length || (this.request.tools.length && this.runtime.options.allowToolBridge) || this.attachments.present) args.push("--dangerously-skip-permissions")
      if (this.stopped) { await this.cleanup(); return }
      const child = this.child = spawn(this.runtime.executable, args, { cwd: this.workspace, env: this.runtime.childEnv, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true })
      if (child.pid) this.runtime.nativeSessions?.register(this.workspace, child.pid)
      child.stdin.on("error", error => this.abort(new AntigravityError(`Antigravity input failed: ${error.message}`, 502, "api_error")))
      let waitingForAgent = agent !== undefined
      if (!waitingForAgent) this.writeReplayStep()
      let stderr = ""
      child.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-8192) })
      child.stdout.on("data", chunk => {
        this.outputBytes += chunk.length
        if (this.outputBytes > 16 * 1024 * 1024) this.abort(new AntigravityError("Antigravity output exceeded 16 MiB", 502, "api_error"))
      })
      const lines = createInterface({ input: child.stdout })
      lines.on("line", line => {
        if (this.stopped) return
        try {
          if (this.terminal) throw new Error("CLI emitted data after its terminal result")
          const event = envelope.parse(JSON.parse(line))
          if (waitingForAgent && (event.event === "init" || event.step_update || event.result?.status === "SUCCESS")) {
            if (event.event !== "init" || event.init?.agent !== agent) throw new Error("agy did not select the Meridian client agent")
            waitingForAgent = false
            this.writeReplayStep()
          }
          if (event.event === "init" && event.conversation_id && !this.conversationId) this.conversationId = event.conversation_id
          if (this.steps.length > 1 && !this.acceptReplayFrame(event)) return
          const step = event.step_update
          const usage = step?.state === "DONE" && step.usage ? { input: step.usage.input_tokens ?? 0, output: step.usage.output_tokens ?? 0, cache: step.usage.cache_read_tokens ?? 0 } : undefined
          const cid = step?.conversation_id ?? event.conversation_id
          const isParentConversation = cid === undefined || (this.conversationId !== undefined && cid === this.conversationId)
          const isParentUsage = usage !== undefined && step?.step_type === "agent_response" && isParentConversation
          const index = step?.step_index
          const isParentStep = isParentConversation && (step?.step_type === "tool" || step?.step_type === "subagent" || step?.step_type === "agent_response")
          if (isParentStep && !isParentUsage) {
            this.activitySinceReport = true
            if (index !== undefined) this.lastActivityIndex = Math.max(this.lastActivityIndex ?? index, index)
          }
          if (isParentUsage) {
            this.outputTokens += usage.output
            const applied = index === undefined ? this.lastUsageIndex === undefined : this.lastUsageIndex === undefined || index > this.lastUsageIndex
            if (applied) {
              // Any write since the previous report opens a new round; a report without new writes keeps the previous round held.
              const unread = this.writtenTokens > (this.report?.writes ?? 0) ? this.resultsSinceReport : this.report?.unread ?? 0
              this.report = { total: usage.input + usage.cache + usage.output, writes: this.writtenTokens, unread }
              this.resultsSinceReport = 0
              if (index !== undefined) this.lastUsageIndex = index
              this.activitySinceReport = false
            }
          }
          if (this.loadingHistory) {
            if (step?.step_type === "tool" || step?.step_type === "subagent") {
              const auditEntries = this.readLoadingAudit()
              const toolName = step.tool_name ?? ""
              const state = step.state ?? "unknown"
              if (!auditEntries || auditEntries.some(entry => entry.allowed)) {
                throw new Error(`Antigravity attempted an action while loading history (step_type=${step.step_type}, tool_name=${toolName || "unknown"}, state=${state})`)
              }
              if (step.step_type === "subagent" || state === "DONE") {
                if (!this.isDeniedLoadingAction(auditEntries, toolName)) {
                  throw new Error(`Antigravity attempted an action while loading history (step_type=${step.step_type}, tool_name=${toolName || "unknown"}, state=${state})`)
                }
              } else {
                this.loadingActionFrames.push({ stepIndex: step.step_index, stepType: step.step_type, toolName, state })
                if (step.step_index !== undefined && this.isRejectedUnknownLoadingTool(step, toolName)) {
                  this.loadingRejectedUnknownTools.add(`${step.step_index}:${toolName}`)
                }
              }
              console.warn("[antigravity] Denied action during history loading", {
                runId: this.id,
                stepIndex: this.stepIndex,
                stepType: step.step_type,
                toolName: step.tool_name,
                state,
                ...(step.tool_info?.error?.message ? { toolError: step.tool_info.error.message.slice(0, 200) } : {}),
              })
            }
            if (usage) {
              this.primingUsage.input += usage.input
              this.primingUsage.output += usage.output
              this.primingUsage.cache += usage.cache
            }
            if (event.event === "result" && event.result) {
              const auditEntries = this.readLoadingAudit()
              if (!auditEntries || auditEntries.some(entry => entry.allowed)) {
                const first = this.loadingActionFrames[0]
                throw new Error(first
                  ? `Antigravity attempted an action while loading history (step_type=${first.stepType}, tool_name=${first.toolName || "unknown"}, state=${first.state})`
                  : "Antigravity attempted an action while loading history")
              }
              for (const frame of this.loadingActionFrames) {
                const rejectedUnknown = frame.stepType === "tool" &&
                  frame.stepIndex !== undefined &&
                  this.loadingRejectedUnknownTools.has(`${frame.stepIndex}:${frame.toolName}`)
                if (!this.isDeniedLoadingAction(auditEntries, frame.toolName) && !rejectedUnknown) {
                  throw new Error(`Antigravity attempted an action while loading history (step_type=${frame.stepType}, tool_name=${frame.toolName || "unknown"}, state=${frame.state})`)
                }
              }
              const deniedOnly = Boolean(event.result.denied_actions?.length) &&
                this.replayInputIndex !== undefined &&
                event.result.status === "SUCCESS" &&
                !event.result.error &&
                this.isDeniedLoadingAction(auditEntries)
              if (event.result.status !== "SUCCESS" || event.result.error || (event.result.denied_actions?.length && !deniedOnly)) {
                const classified = classifyAgFailure(event.result.error || "Antigravity history loading failed", !!event.result.error)
                this.abort(classified.status === 502 && classified.type === "api_error"
                  ? new AntigravityError(classified.message, 502, "invalid_request_error", undefined, false)
                  : classified)
                return
              }
              this.stepIndex++
              this.replayInputIndex = undefined
              this.loadingAuditOffset = auditEntries.length
              this.loadingActionFrames = []
              this.loadingRejectedUnknownTools.clear()
              this.writeReplayStep()
              this.resumeModelTimer()
            }
            return
          }
          if ((step?.step_type === "tool" || step?.step_type === "subagent") && step.tool_name && agNativeTools(this.runtime.options).includes(step.tool_name)) this.runtime.recordNative({ runId: this.id, name: step.tool_name, state: step.state ?? "unknown", timestamp: Date.now() })
          if (step?.step_type === "agent_response" && step.text_delta && !this.request.output_config?.format) {
            if (step.text_delta.trim()) this.replayFinalText = true
            if (this.steps.length > 1 && !this.replayTextDecided) {
              this.replayText += step.text_delta
              const trimmed = this.replayText.trimStart()
              if (!this.replayMarker.startsWith(trimmed) && !(trimmed.startsWith(this.replayMarker) && trimmed.slice(this.replayMarker.length).trim() === "")) {
                this.replayTextDecided = true
                this.queue.push({ kind: "text", text: this.replayText })
                this.replayText = ""
              }
            } else this.queue.push({ kind: "text", text: step.text_delta })
          }
          if (usage) this.queue.push({ kind: "usage", ...usage, parent: isParentUsage })
          if (event.event === "result" && event.result) {
            this.terminal = true
            if (this.replayText && this.replayText.trim() !== this.replayMarker) {
              this.queue.push({ kind: "text", text: this.replayText })
              this.replayText = ""
            }
            if (event.result.status !== "SUCCESS" || event.result.error || event.result.denied_actions?.length) {
              this.abort(classifyAgFailure(event.result.error || "Antigravity denied an action; client-owned tool policy or account permission prevented completion", !!event.result.error))
            } else if (this.steps.length > 1 && !this.replayTextDecided && this.replayText.trim() === this.replayMarker && this.toolCalls === 0) {
              this.abort(new AntigravityError("Antigravity returned only a history acknowledgement", 502, "invalid_request_error", undefined, false))
            } else if (this.steps.length > 1 && !this.replayFinalText) {
              this.abort(new AntigravityError("Antigravity returned no final text after loading history", 502, "api_error"))
            } else if (this.pending.size) this.abort(new AntigravityError("Antigravity ended with unresolved client tools", 502, "api_error"))
            // Success is committed only after a clean process exit, not merely a result line.
            else if (this.request.output_config?.format) {
              if (!Object.hasOwn(event.result, "structured_output") || event.result.structured_output === undefined) throw new Error("CLI omitted required structured_output")
              const invalid = this.outputValidator && agSchemaError(this.outputValidator, event.result.structured_output)
              if (invalid) throw new Error("CLI structured_output did not satisfy the requested schema: " + invalid)
              this.structuredText = JSON.stringify(event.result.structured_output)
              this.queue.observeOutput()
            }
            // The final reported call has read every accepted tool result.
            const reportedLast = this.lastActivityIndex === undefined || (this.lastUsageIndex !== undefined && this.lastUsageIndex >= this.lastActivityIndex)
            if (!this.stopped && !this.activitySinceReport && reportedLast && this.report) this.report.unread = 0
            if (!this.stopped && this.reusable) {
              this.runtime.completed++
              this.pauseModelTimer()
              clearTimeout(this.absoluteTimer)
              this.idle = true
              this.queue.push({ kind: "end" })
              this.pendingTimer = setTimeout(() => this.abort(new Error("Idle conversation expired"), "retired"), this.runtime.idleConversationMs)
              this.pendingTimer.unref()
            }
          }
        } catch (error) {
          if (error instanceof AgStepBudgetError || error instanceof AntigravityError) { this.abort(error); return }
          const message = `Invalid Antigravity stream: ${String(error)}`
          this.abort(this.loadingHistory
            ? new AntigravityError(message, 502, "invalid_request_error", undefined, false)
            : new AntigravityError(message, 502, "api_error"))
        }
      })
      child.once("error", error => this.abort(new AntigravityError(`Cannot start agy: ${error.message}`, 503, "api_error")))
      child.once("close", (code, signal) => {
        this.exited = true
        if (this.terminal && !this.stopped && !this.reusable) {
          if (code !== 0 || signal) this.abort(classifyAgFailure("Antigravity exited unsuccessfully after its result"))
          else {
            this.runtime.completed++
            if (this.structuredText !== undefined) this.queue.push({ kind: "text", text: this.structuredText })
            this.queue.push({ kind: "end" })
          }
        }
        if (!this.terminal && !this.stopped) this.abort(classifyAgFailure(`Antigravity exited without a result${stderr ? ": " + stderr.slice(-1000) : ""}`))
        if (this.reusable && !this.stopped) this.abort(new Error("Native conversation process exited"), this.idle ? "retired" : "failed")
        void this.cleanup()
      })

    } catch (error) {
      this.abort(error instanceof Error ? error : new Error(String(error)))
      await this.cleanup()
      throw error
    }
  }
  dispatchCall(id: string | number, name: string, input: Record<string, unknown>): Promise<AgToolReply> {
    const key = typeof id + ':' + id
    const identity = stable({ name, input })
    const existing = this.rpcCalls.get(key)
    if (existing) {
      if (existing.identity !== identity) return Promise.reject(new Error("MCP request ID was reused for a different tool call"))
      return existing.result
    }
    if (this.rpcCalls.size >= this.runtime.maxClientToolCalls) return Promise.reject(new Error(`Antigravity turn exceeded ${this.runtime.maxClientToolCalls} tool calls`))
    const result = this.call(name, input)
    this.rpcCalls.set(key, { identity, result })
    return result
  }
  dispatchBatch(id: string | number, input: Record<string, unknown>): Promise<AgToolReply> {
    if (this.replayBlocksTools) throw new Error("Client tools are disabled during Antigravity history loading")
    const parsed = batchParams.parse(input)
    const key = typeof id + ':' + id
    const identity = stable({ batch: parsed })
    const existing = this.rpcCalls.get(key)
    if (existing) return existing.identity === identity ? existing.result : Promise.reject(new Error("MCP request ID was reused for a different tool call"))
    if (this.rpcCalls.size >= this.runtime.maxClientToolCalls) return Promise.reject(new Error(`Antigravity turn exceeded ${this.runtime.maxClientToolCalls} tool calls`))
    if (this.pending.size + parsed.calls.length > 32) return Promise.reject(new Error("Too many outstanding tools"))
    const allowed = availableAgTools(this.request)
    for (const call of parsed.calls) {
      const validator = this.toolValidators.get(call.name)
      if (!allowed.some(tool => tool.name === call.name) || !validator) return Promise.reject(new Error("Unknown or excluded client tool"))
      const invalid = agSchemaError(validator, call.arguments)
      if (invalid) return Promise.reject(new Error(`Invalid arguments for ${call.name}: ${invalid}`))
    }
    if (this.toolCalls + parsed.calls.length > this.runtime.maxClientToolCalls) return Promise.reject(new Error(`Antigravity conversation exceeded ${this.runtime.maxClientToolCalls} client tool calls`))
    const batch: AgPendingBatch = { calls: parsed.calls.map(call => ({ name: call.name, arguments: call.arguments })), replies: new Map() }
    const result = (async () => {
      await Promise.all(parsed.calls.map(call => this.grammars.validate(call.name, call.arguments)))
      if (this.pending.size + parsed.calls.length > 32 || this.toolCalls + parsed.calls.length > this.runtime.maxClientToolCalls) throw new Error('Parallel tool capacity changed during validation')
      return Promise.all(batch.calls.map(entry => this.call(entry.name, entry.arguments, true, batch, entry)))
    })().then(results => ({ ...formatAgBatchReply(batch.calls, results), mcpText: batch.mcpText }))
    this.rpcCalls.set(key, { identity, result })
    return result
  }
  async call(name: string, input: Record<string, unknown>, grammarChecked = false, batch?: AgPendingBatch, batchEntry?: { id?: string }): Promise<AgToolReply> {
    if (this.replayBlocksTools) throw new Error("Client tools are disabled during Antigravity history loading")
    if (this.stopped || this.terminal) throw new Error("Turn is closed")
    const validate = this.toolValidators.get(name)
    if (!validate) throw new Error("Unknown client tool")
    const invalid = agSchemaError(validate, input)
    if (invalid) throw new Error(`Invalid arguments for ${name}; correct them to match the supplied schema: ${invalid}`)
    if (!grammarChecked) await this.grammars.validate(name, input)
    if (this.stopped || this.terminal) throw new Error("Turn is closed")
    if (this.pending.size >= 32) throw new Error("Too many outstanding tools")
    if (this.toolCalls >= this.runtime.maxClientToolCalls) throw new Error(`Antigravity conversation exceeded ${this.runtime.maxClientToolCalls} client tool calls`)
    this.toolCalls++
    if (this.replayText) {
      this.queue.push({ kind: "text", text: this.replayText })
      this.replayText = ""
    }
    this.replayTextDecided = true
    const call: AgCall = { type: "tool_use", id: "toolu_agy_" + randomUUID().replaceAll("-", ""), name, input }
    if (batchEntry) batchEntry.id = call.id
    return new Promise((resolve, reject) => {
      this.pending.set(call.id, { call, resolve, reject, ...(batch ? { batch } : {}) })
      this.runtime.toolOwners.set(call.id, this)
      this.queue.push({ kind: "tool", call })
    })
  }
  get active(): boolean { return !this.idle && !this.stopped }
  get reclaimable(): boolean { return !this.busy && (this.delivered.length > 0 || this.idle) && !this.stopped }
  matches(request: AgRequest): boolean {
    return this.reusable && this.toolCalls < 128 && this.idle && !this.stopped && !this.busy && request.messages.length > this.history.length &&
      sameAgLiveProcessContract(this.request, request) && historyKey(this.history) === historyKey(request.messages.slice(0, this.history.length)) &&
      request.messages.slice(this.history.length).every(message => message.role === "user")
  }
  rememberCompleted(): void { this.completedSnapshot = true }
  async resume(request: AgRequest, observe: AgStepObserver, signal?: AbortSignal): Promise<void> {
    this.completedSnapshot = false
    this.latestUsage = undefined
    this.continuation = "live"
    this.busy = true
    this.idle = false
    clearTimeout(this.pendingTimer)
    this.beginTurn()
    const cancel = () => this.abort(new AntigravityError("Request cancelled", 499, "api_error"))
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
    try {
      await this.runtime.verifyAccount()
      const delta = await this.attachments!.messages(request.messages.slice(this.history.length))
      if (this.stopped || signal?.aborted || this.runtime.draining) throw new AntigravityError("Native conversation is no longer available", 409)
      Object.assign(this.request, request)
      this.contract = contractKey(request)
      this.history = request.messages
      this.terminal = false; this.idle = false; this.outputBytes = 0
      this.steps = []; this.stepIndex = 0; this.replayText = ""; this.replayTextDecided = false
      await this.stageToolSchemas(request)
      const limit = { bytes: this.runtime.promptBytes, tokens: this.runtime.historyLimits.stepTokens }
      const render = (messages: AgMessage[]) => renderAgPrompt({ ...this.framed(request), messages }, agNativeTools(this.runtime.options), { continuation: true, inlineToolSchemas: this.runtime.options.inlineToolSchemas }) + this.promptSuffix
      const prompt = fitAgStep({ messages: delta, render, protect: latestTypedRequest(delta), limit, observe })?.prompt ?? assertAgStep(render(delta), limit, true)
      this.checkContext(prompt, request.max_tokens)
      this.writeInput(prompt)
      this.runtime.reused++
    } catch (error) {
      // A rendered continuation over the budget retires the process; create() falls back to a fresh replay.
      this.abort(error instanceof Error ? error : new Error(String(error)), error instanceof AgStepBudgetError ? "reclaimed" : "failed")
      throw error
    } finally { signal?.removeEventListener("abort", cancel) }
  }
  /** MCP text for one client tool reply, moving oversized content to allow-listed workspace files. */
  async mcpToolText(value: AgToolReply): Promise<string> {
    const followup = value.clientMessages?.length ? value.clientMessages : undefined
    const isError = value.is_error ?? false
    const inline = JSON.stringify({ meridian_client_result: value.content ?? "", meridian_client_followup: followup, is_error: isError })
    const limit = agMcpInlineBytes()
    if (Buffer.byteLength(inline) <= limit || !this.attachments) return inline
    const content = value.content ?? ""
    const structured = Array.isArray(content)
    const text = structured ? JSON.stringify(content, null, 2) : content
    const file = {
      meridian_client_result_file: await this.attachments.addText("client-result", text),
      ...(structured ? { meridian_client_result_file_encoding: "json" } : {}),
      bytes: Buffer.byteLength(text),
      lines: text.split("\n").length,
    }
    const pointer = JSON.stringify({ ...file, meridian_client_followup: followup, is_error: isError })
    if (Buffer.byteLength(pointer) <= limit) return pointer
    return JSON.stringify({ ...file, meridian_client_followup_file: await this.attachments.addText("client-followup", JSON.stringify(followup)), is_error: isError })
  }
  markDelivered(calls: AgCall[]): void {
    this.pauseModelTimer()
    clearTimeout(this.pendingTimer)
    this.delivered = calls
    this.pendingTimer = setTimeout(() => this.abort(new AntigravityError("Client tool result deadline expired; completed history can be replayed", 409, "invalid_request_error")), this.runtime.pendingToolTimeoutMs)
    this.pendingTimer.unref()
  }
  async toolBatch(first: AgCall): Promise<AgCall[]> {
    if (this.request.tool_choice && "disable_parallel_tool_use" in this.request.tool_choice && this.request.tool_choice.disable_parallel_tool_use) return [first]
    // The CLI has no batch-end frame. Coalesce calls already in flight for one
    // bounded scheduling window; later calls remain queued for the next response.
    await new Promise(resolve => setTimeout(resolve, 25))
    return [first, ...this.queue.takeQueuedTools()]
  }
  async accept(results: AgResult[], clientMessages: AgMessage[], observe: AgStepObserver): Promise<"accepted" | "replay"> {
    this.continuation = "tool-result"
    if (results.length !== this.delivered.length || results.some(result => !this.delivered.some(call => call.id === result.tool_use_id))) throw new AntigravityError("Tool results must match the entire delivered batch", 409)
    const incoming: AgMessage[] = [{ role: "user", content: results }, ...clientMessages]
    if (hasAgImages(incoming) && !this.runtime.options.allowToolBridge) throw new AntigravityError("Images require explicit MERIDIAN_AGY_ALLOW_TOOL_BRIDGE=1")
    const imageTokens = countAgImages(incoming) * AG_IMAGE_TOKENS
    this.resumeModelTimer()
    // Prepare the whole batch before resolving anything: malformed attachments
    // must never partially execute a continuation.
    const prepared: AgResult[] = []
    for (const result of results) prepared.push(await this.attachments!.toolResult(result))
    const messages = await this.attachments!.messages(clientMessages)
    if (this.stopped || results.some(result => !this.pending.has(result.tool_use_id))) throw new AntigravityError("Tool result was not requested by this turn", 409)
    const batch = JSON.stringify({ results: prepared, messages })
    if (!this.contextFits(estimateAgTextTokens(batch) + imageTokens, this.request.max_tokens)) throw new AgStepBudgetError(Buffer.byteLength(batch), "prompt is too long: Antigravity cannot fit this input in the remaining budget; compact the conversation", false)
    // Stage every MCP spill file before resolving or consuming any call: if the
    // conversation attachment cap rejects one reply, nothing is delivered.
    const replies = new Map<string, AgToolReply>()
    for (let index = 0; index < results.length; index++) {
      replies.set(results[index]!.tool_use_id, { ...prepared[index]!, clientMessages: index === 0 ? messages : [] })
    }
    const stagedStandalone = new Map<string, string>()
    const touchedBatches = new Set<AgPendingBatch>()
    for (const result of results) {
      const pending = this.pending.get(result.tool_use_id)!
      if (!pending.batch) stagedStandalone.set(result.tool_use_id, await this.mcpToolText(replies.get(result.tool_use_id)!))
      else touchedBatches.add(pending.batch)
    }
    const stagedBatches = new Map<AgPendingBatch, string>()
    for (const pendingBatch of touchedBatches) {
      if (pendingBatch.calls.every(call => call.id !== undefined && (pendingBatch.replies.has(call.id) || replies.has(call.id)))) {
        const ordered = pendingBatch.calls.map(call => pendingBatch.replies.get(call.id!) ?? replies.get(call.id!)!)
        stagedBatches.set(pendingBatch, await this.mcpToolText(formatAgBatchReply(pendingBatch.calls, ordered)))
      }
    }
    if (this.stopped || results.some(result => !this.pending.has(result.tool_use_id))) throw new AntigravityError("Tool result was not requested by this turn", 409)
    const batchTokens = estimateAgTextTokens(batch) + 32 + imageTokens
    this.writtenTokens += batchTokens
    this.resultsSinceReport += batchTokens
    this.activitySinceReport = true
    clearTimeout(this.pendingTimer)
    this.delivered = []
    for (const [pendingBatch, mcpText] of stagedBatches) pendingBatch.mcpText = mcpText
    for (const result of results) {
      const pending = this.pending.get(result.tool_use_id)!
      const reply = replies.get(result.tool_use_id)!
      this.pending.delete(result.tool_use_id)
      this.runtime.rememberConsumedTool(result.tool_use_id)
      this.runtime.toolOwners.delete(result.tool_use_id)
      if (pending.batch) {
        pending.batch.replies.set(result.tool_use_id, reply)
        pending.resolve(reply)
      } else {
        pending.resolve({ ...reply, mcpText: stagedStandalone.get(result.tool_use_id) })
      }
    }
    return "accepted"
  }
  async stopAtSequence(): Promise<void> {
    this.abort(new AntigravityError("Client stop sequence reached", 499, "api_error"), "completed")
    await this.settled
  }
  abort(error: Error, outcome: "failed" | "completed" | "reclaimed" | "retired" = "failed"): void {
    if (this.stopped) return
    this.stopped = true
    this.attachmentAbort.abort()
    if (outcome === "failed") this.runtime.failed++
    else if (outcome === "reclaimed") this.runtime.reclaimed++
    else if (outcome === "completed" && !this.exited) this.runtime.completed++
    this.queue.fail(error)
    for (const [id, pending] of this.pending) { this.runtime.toolOwners.delete(id); pending.reject(error) }
    this.pending.clear()
    clearTimeout(this.timer); clearTimeout(this.absoluteTimer); clearTimeout(this.pendingTimer)
    if (this.child?.pid && !this.exited) {
      this.signal("SIGTERM")
      this.killTimer = setTimeout(() => this.signal("SIGKILL"), 1000)
      this.killTimer.unref()
    }
  }
  private signal(signal: NodeJS.Signals): void {
    if (!this.child?.pid) return
    signalAgProcess(this.child, signal)
  }
  private stateFailure(error: unknown) { this.runtime.stateError = String(error); console.error("[antigravity] Workspace retention failed:", String(error)) }
  private cleanup(): Promise<void> {
    this.cleaning ??= this.cleanupOnce()
    return this.cleaning
  }
  private async cleanupOnce(): Promise<void> {
    clearTimeout(this.timer); clearTimeout(this.absoluteTimer); clearTimeout(this.pendingTimer); clearTimeout(this.killTimer)
    this.runtime.settling.add(this.settled)
    this.runtime.runs.delete(this.id)
    if (this.workspace) {
      try {
        const lines = (await readFile(join(this.workspace, 'policy-audit.jsonl'), 'utf8')).split('\n').filter(Boolean)
        for (const line of lines) {
          const audit = z.object({ name: z.string().max(200), allowed: z.boolean() }).parse(JSON.parse(line))
          if (!audit.allowed) this.runtime.recordNative({ runId: this.id, name: audit.name, state: 'denied', timestamp: Date.now() })
        }
      } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) console.error('[antigravity] Policy audit read failed:', String(error)) }
    }
    let retained = false
    if (this.completedSnapshot && this.workspace && this.conversationId && this.runtime.nativeSessions?.eligible({ ...this.request, messages: this.history })) {
      try { this.runtime.nativeSessions.save(this.request, this.history, { conversationId: this.conversationId, workspace: this.workspace, count: this.history.length }); retained = true }
      catch (error) { console.error('[antigravity] Native resume snapshot failed:', String(error)) }
    }
    try {
      if (this.workspace && !retained) await rm(this.workspace, { recursive: true, force: true })
      else if (retained) for (const file of this.toolSchemaFiles) await rm(file, { force: true })
    }
    catch (error) { console.error("[antigravity] Temporary workspace cleanup failed:", String(error)) }
    if (this.workspace) try { this.runtime.nativeSessions?.release(this.workspace) } catch (error) { this.stateFailure(error) }
    this.runtime.settling.delete(this.settled)
    this.settledResolve()
  }
}

export class AntigravityRuntime {
  readonly historyLimits = agHistoryLimits()
  readonly promptBytes = Math.min(agPromptByteLimit() || this.historyLimits.stepBytes, this.historyLimits.stepBytes)
  // Exited processes leave admission maps before asynchronous workspace cleanup.
  // Keep joining them before the backend closes the shared state database.
  readonly settling = new Set<Promise<void>>()
  readonly executable: string
  readonly turnTimeoutMs: number
  readonly turnMaxDurationMs: number
  readonly pendingToolTimeoutMs: number
  readonly idleConversationMs: number
  readonly maxConcurrent: number
  readonly childEnv: NodeJS.ProcessEnv
  // Warm live conversations; expired or restarted processes replay client history.
  readonly plugins: AgPlugins
  readonly state?: AgState
  readonly nativeSessions?: AgNativeSessions
  restored = 0
  stateError?: string
  readonly runs = new Map<string, AntigravityRun>()
  readonly toolOwners = new Map<string, AntigravityRun>()
  // Bounded duplicate protection, not a durable or exactly-once execution ledger.
  private readonly consumedTools = new Set<string>()
  readonly recoveringTools = new Set<string>()
  /** A response or its aborted process is still running from one of these consumed results. */
  continuesFromResults(ids: readonly string[]): boolean {
    const wanted = new Set(ids)
    return ids.some(id => this.recoveringTools.has(id)) || [...this.runs.values()].some(run => (run.busy || run.closing)
      && run.history.some(message => blocks(message).some(block => block.type === "tool_result" && wanted.has(block.tool_use_id))))
  }
  // Results whose consuming response ended (completed, cancelled or failed
  // retryably) before any client tool call reached the client. Their batch is
  // finished history and may replay fresh. Same bound as the consumed guard.
  private readonly replayableResults = new Set<string>()
  isReplayableResult(id: string): boolean {
    const key = createHash("sha256").update(id).digest("hex")
    return this.replayableResults.has(key) || !!this.state?.get("replayable-results", key, "")
  }
  rememberReplayableResult(id: string): void {
    const key = createHash("sha256").update(id).digest("hex")
    this.state?.put("replayable-results", key, "", "true", Date.now() + 30 * 60_000, 4096, 1024 * 1024)
    this.replayableResults.add(key)
    if (this.replayableResults.size > 4096) this.replayableResults.delete(this.replayableResults.values().next().value!)
  }
  /** A later response from these results delivered a client tool call the client may have run. */
  forgetReplayableResult(id: string): void {
    const key = createHash("sha256").update(id).digest("hex")
    this.replayableResults.delete(key)
    this.state?.delete("replayable-results", key, "")
  }
  hasConsumedTool(id: string): boolean { const key = createHash("sha256").update(id).digest("hex"); return this.consumedTools.has(key) || !!this.state?.get("consumed-tools", key, "") }
  rememberConsumedTool(id: string): void {
    // Recovered IDs are client-supplied; retain fixed-size digests, never large strings.
    const key = createHash("sha256").update(id).digest("hex")
    this.state?.put("consumed-tools", key, "", "true", Date.now() + 30 * 60_000, 4096, 1024 * 1024)
    this.consumedTools.add(key)
    if (this.consumedTools.size > 4096) this.consumedTools.delete(this.consumedTools.values().next().value!)
  }
  private readonly interruptedContinuations = new Map<string, number>()
  private readonly interruptedJoins = new Map<string, Promise<void>>()
  waitForInterruptedContinuation(request: AgRequest): Promise<void> {
    return this.interruptedJoins.get(this.continuationKey(request)) ?? Promise.resolve()
  }
  async recordInterruptedAfterJoin(request: AgRequest, settled: Promise<void>): Promise<void> {
    const key = this.continuationKey(request)
    const joining = settled.then(() => this.rememberInterruptedContinuation(request))
    this.interruptedJoins.set(key, joining)
    try { await joining } finally { this.interruptedJoins.delete(key) }
  }
  private continuationKey(request: AgRequest, history = historyKey): string {
    return createHash("sha256").update(contractKey(request) + history(request.messages) + stable(request.tool_choice)).digest("hex")
  }
  canRetryContinuation(request: AgRequest): boolean {
    if (this.options.allowNativeBrowser || this.options.allowNativeSubagents) return false
    const key = this.continuationKey(request)
    for (const [id, expires] of this.interruptedContinuations) if (expires <= Date.now()) this.interruptedContinuations.delete(id)
    if (this.interruptedContinuations.has(key)) return true
    if (!this.state) return false
    if (this.state.get("interrupted-continuations", key, "")) return true
    const previous = this.continuationKey(request, exactHistoryKey)
    return previous !== key && !!this.state.get("interrupted-continuations", previous, "")
  }
  rememberInterruptedContinuation(request: AgRequest): void {
    const key = this.continuationKey(request), expires = Date.now() + 30 * 60_000
    this.state?.put("interrupted-continuations", key, "", "true", expires, 256, 65536)
    this.interruptedContinuations.delete(key)
    this.interruptedContinuations.set(key, expires)
    if (this.interruptedContinuations.size > 256) this.interruptedContinuations.delete(this.interruptedContinuations.keys().next().value!)
  }
  forgetInterruptedContinuation(request: AgRequest): void {
    const key = this.continuationKey(request)
    if (this.state) {
      this.state.delete("interrupted-continuations", key, "")
      const previous = this.continuationKey(request, exactHistoryKey)
      if (previous !== key) this.state.delete("interrupted-continuations", previous, "")
    }
    this.interruptedContinuations.delete(key)
  }
  mcpUrl = ""
  draining = false
  cliVersion = ""
  reused = 0
  reclaimed = 0
  completed = 0
  failed = 0
  preparing = 0
  readonly nativeActivity: Array<{ runId: string; name: string; state: string; timestamp: number }> = []
  recordNative(event: { runId: string; name: string; state: string; timestamp: number }): void { try { this.state?.put("native", randomUUID(), "", JSON.stringify(event), Date.now() + 30 * 86400000, 500, 1024 * 1024) } catch (error) { this.stateError = String(error) }; this.nativeActivity.unshift(event); this.nativeActivity.length = Math.min(this.nativeActivity.length, 500) }
  readonly requests: AgExchange[] = []
  private readonly activityBuckets = new Map<number, { requests: number; errors: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }>()
  readonly totals = { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
  private quota: AgQuota = { windows: [] }
  private quotaCheckedAt = 0
  private quotaCheck?: Promise<AgQuota>
  private statusRefresh?: Promise<void>
  private statusCheckedAt = 0
  private providerError?: string
  private readonly shutdown = new AbortController()
  private server?: Server
  private initialization?: Promise<void>
  private models: string[] = []
  private checkedAt = 0
  private verifying?: Promise<void>
  private checking?: Promise<string[]>
  private closing?: Promise<void>
  readonly maxClientToolCalls = agClientToolCallLimit()
  maxAttachmentBytes = 32 * 1024 * 1024
  constructor(readonly options: AntigravityOptions = {}) {
    this.plugins = new AgPlugins(options.plugins, options.pluginPaths)
    this.executable = options.executable ?? "agy"
    this.maxConcurrent = options.maxConcurrent ?? 4
    this.turnTimeoutMs = options.turnTimeoutMs ?? 300_000
    if (!Number.isSafeInteger(this.turnTimeoutMs) || this.turnTimeoutMs <= 0 || this.turnTimeoutMs > 2_147_483_647) throw new Error("Antigravity model phase deadline must be an integer from 1 to 2147483647 ms")
    this.pendingToolTimeoutMs = options.pendingToolTimeoutMs ?? 60_000
    for (const value of [this.maxConcurrent, this.pendingToolTimeoutMs]) if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Antigravity limits must be positive integers")
    this.turnMaxDurationMs = options.turnMaxDurationMs ?? 7_200_000
    if (!Number.isSafeInteger(this.turnMaxDurationMs) || this.turnMaxDurationMs <= 0 || this.turnMaxDurationMs > 2_147_483_647) throw new Error("Antigravity absolute turn deadline must be an integer from 1 to 2147483647 ms")
    this.idleConversationMs = options.idleConversationMs ?? this.pendingToolTimeoutMs
    // The new option has its own range; leaving it unset retains every
    // previously accepted tool deadline rather than adding a startup refusal.
    if (options.idleConversationMs !== undefined && (!Number.isSafeInteger(this.idleConversationMs) || this.idleConversationMs <= 0 || this.idleConversationMs > 86_400_000)) throw new Error("Antigravity idle conversation time must be an integer from 1 to 86400000 ms")
    this.state = options.statePath ? new AgState(options.statePath) : undefined
    try {
    this.nativeSessions = this.state && options.statePath ? new AgNativeSessions(this.state, options.statePath, options) : undefined
    for (const json of this.state?.list('exchanges').reverse() ?? []) this.record(exchangeSchema.parse(JSON.parse(json)), false)
    for (const json of this.state?.list('native') ?? []) this.nativeActivity.push(nativeSchema.parse(JSON.parse(json)))
    } catch (error) { this.state?.close(); throw error }
    this.childEnv = { ...process.env }
    for (const key of Object.keys(this.childEnv)) if (/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_GENAI_USE_.*|GOOGLE_GEMINI_BASE_URL|ANTHROPIC_.*|OPENAI_.*|OPENROUTER_.*|AZURE_OPENAI_.*|MERIDIAN_API_KEY)$/.test(key)) delete this.childEnv[key]
    this.childEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE ??= "95%"
  }
  record(exchange: AgExchange, persist = true): void {
    if (persist) try { this.state?.put('exchanges', exchange.requestId, '', JSON.stringify(exchange), Date.now() + 30 * 86400000, 10000, 8 * 1024 * 1024) } catch (error) { this.stateError = String(error) }
    this.requests.unshift(exchange)
    this.requests.length = Math.min(this.requests.length, 500)
    const minute = Math.floor(exchange.timestamp / 60000)
    const bucket = this.activityBuckets.get(minute) ?? { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
    bucket.requests++; if (exchange.status >= 400) bucket.errors++
    bucket.inputTokens += exchange.inputTokens; bucket.outputTokens += exchange.outputTokens; bucket.cacheReadTokens += exchange.cacheReadTokens
    this.activityBuckets.set(minute, bucket)
    this.activity()
    this.totals.requests++; if (exchange.status >= 400) this.totals.errors++
    this.totals.inputTokens += exchange.inputTokens; this.totals.outputTokens += exchange.outputTokens; this.totals.cacheReadTokens += exchange.cacheReadTokens
  }
  activity() {
    const oldest = Math.floor(Date.now() / 60000) - 59
    const result = { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
    for (const [minute, bucket] of this.activityBuckets) {
      if (minute < oldest) { this.activityBuckets.delete(minute); continue }
      for (const key of Object.keys(result) as Array<keyof typeof result>) result[key] += bucket[key]
    }
    return result
  }
  providerFacts() {
    if (!this.draining && !this.statusRefresh && Date.now() - this.statusCheckedAt >= 10000) {
      this.statusCheckedAt = Date.now()
      this.statusRefresh = Promise.all([this.accountQuota(), this.availableModels()]).then(() => { this.providerError = undefined }).catch(error => { this.providerError = error instanceof Error ? error.message : String(error) }).finally(() => { this.statusRefresh = undefined })
    }
    return { quota: this.quota, models: this.models, error: this.providerError || this.quota.error, loading: !this.quota.fetchedAt && !this.quota.error && !this.providerError }
  }
  async accountQuota(): Promise<AgQuota> {
    if (Date.now() - this.quotaCheckedAt < (this.quota.error ? 10_000 : 60_000)) return this.quota
    this.quotaCheck ??= (async () => {
      try {
        await this.verifyAccount()
        const result = await exec(this.executable, ["-p", "/usage", "--output-format", "json"], { env: this.childEnv, timeout: 20_000, maxBuffer: 1024 * 1024, signal: this.shutdown.signal })
        const groups = quotaSchema.parse(JSON.parse(result.stdout)).command.data.groups
        const windows = groups.flatMap(group => group.buckets.map(bucket => {
          const reset = bucket.reset_time === undefined ? null : Date.parse(bucket.reset_time)
          return { type: bucket.id, group: group.name, utilization: 1 - bucket.remaining_fraction, resetsAt: reset === 0 ? null : reset }
        }))
        if (windows.some(window => window.resetsAt !== null && !Number.isFinite(window.resetsAt))) throw new Error("CLI returned an invalid quota reset time")
        this.quota = { fetchedAt: Date.now(), windows }
      } catch (error) { this.quota = { ...this.quota, error: error instanceof Error ? error.message : String(error) } }
      this.quotaCheckedAt = Date.now()
      return this.quota
    })().finally(() => { this.quotaCheck = undefined })
    return this.quotaCheck
  }
  private accountRetryAt = 0
  async verifyAccount(): Promise<void> {
    if (this.shutdown.signal.aborted) throw new AntigravityError("Antigravity is shutting down", 503, "api_error")
    const retryAfter = Math.ceil((this.accountRetryAt - Date.now()) / 1000)
    if (retryAfter > 0) throw new AgPoolFailure("account_cooldown", `Antigravity account checks are cooling down after a CLI failure; retry in ${retryAfter} seconds. No model request was sent.`, retryAfter)
    this.verifying ??= this.verifyAccountOnce().catch(error => this.probeFailed(error)).finally(() => { this.verifying = undefined })
    return this.verifying
  }
  private probeFailed(error: unknown): never {
    if (error instanceof ProbeFailure && error.reason !== 'cancelled') {
      this.accountRetryAt = Date.now() + 5000
      throw new AgPoolFailure("account_cooldown", error.message + '; retry after 5 seconds. Check that agy --version, agy -p /config and agy models work in your terminal.', 5)
    }
    throw error
  }
  private async verifyAccountOnce(): Promise<void> {
    if (process.platform === "win32" && !this.options.allowUnverifiedWindows) throw new Error("Windows Antigravity transport is awaiting authenticated live verification; set antigravity.allowUnverifiedWindows only for the platform acceptance gate")
    const options = { env: this.childEnv, signal: this.shutdown.signal }
    this.cliVersion = (await readAgProbe(this.executable, "version", options)).trim()
    const config = await readAgProbe(this.executable, "configuration", options)
    // agy 1.5.5 through 1.5.27 print the effective settings as a TSV block inside `response`,
    // replacing 1.2.7's command.data.config envelope. An explicit `false` credits
    // row is required: a missing or malformed row is indeterminate, not verified disabled.
    let parsed: unknown
    try { parsed = JSON.parse(config) } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new Error("Expected JSON from agy -p /config --output-format json")
    }
    const envelope = z.object({ status: z.string(), response: z.string() }).safeParse(parsed)
    if (!envelope.success) throw new Error("Expected agy /config JSON with a status and TSV response")
    if (envelope.data.status !== "SUCCESS") throw new Error("Antigravity subscription configuration check did not succeed; configure agy first")
    const required = ["customModelsConfig", "modelProvider", "gcp", "useG1Credits"]
    const settings = new Map<string, string>()
    for (const row of envelope.data.response.split("\n")) {
      const tab = row.indexOf("\t")
      if (tab < 0) continue
      const key = row.slice(0, tab)
      if (!required.includes(key)) continue
      if (settings.has(key)) throw new Error("Antigravity /config has duplicate " + key + " rows; check the CLI configuration output")
      settings.set(key, row.slice(tab + 1))
    }
    for (const key of required) {
      if (!settings.has(key)) throw new Error("Antigravity /config is missing " + key + "; check the CLI configuration output")
    }
    if (settings.get("customModelsConfig") !== "") throw new Error("Antigravity custom model providers must be disabled for subscription-only access")
    if (settings.get("modelProvider") !== "" || settings.get("gcp") !== "" || settings.get("useG1Credits") !== "false") throw new Error("Antigravity requires default account authentication with paid overage credits disabled; configure agy first")
  }
  async availableModels(): Promise<string[]> {
    if (Date.now() - this.checkedAt < 60_000) return this.models
    this.checking ??= (async () => {
      await this.verifyAccount()
      const output = await readAgProbe(this.executable, "models", { env: this.childEnv, signal: this.shutdown.signal }).catch(error => this.probeFailed(error))
      const models = output.split("\n").filter(line => line.includes("\t")).map(line => line.split("\t")[0]!).filter(Boolean)
      if (!models.length) throw new Error("No account models available; sign in using agy")
      this.models = models; this.checkedAt = Date.now(); return models
    })().finally(() => { this.checking = undefined })
    return this.checking
  }
  async initialize(): Promise<void> {
    this.initialization ??= (async () => {
      await this.plugins.init()
      await this.availableModels()
      if (this.options.allowNativeBrowser) {
        try {
          const version = await exec(this.options.browserMcpExecutable ?? "chrome-devtools-mcp", ["--version"], { env: this.childEnv, timeout: 10000, maxBuffer: 65536, signal: this.shutdown.signal })
          if (version.stdout.trim() !== "1.9.0") throw new Error("Expected Chrome DevTools MCP 1.9.0")
        } catch (error) {
          throw new Error("Native browser requires installed chrome-devtools-mcp@1.9.0 and Chrome; configure MERIDIAN_AGY_BROWSER_MCP_PATH if it is not on PATH: " + String(error))
        }
      }
      if (this.draining) throw new Error("Antigravity is shutting down")
      this.server = createServer((req, res) => { void this.handleMcp(req, res) })
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject)
        this.server!.listen(0, "127.0.0.1", resolve)
      })
      const address = this.server.address()
      if (!address || typeof address === "string") throw new Error("Cannot bind MCP listener")
      this.mcpUrl = `http://127.0.0.1:${address.port}`
    })().catch(error => { this.initialization = undefined; throw error })
    return this.initialization
  }
  async create(request: AgRequest, signal?: AbortSignal, observe: AgStepObserver = () => undefined, forceFresh = false): Promise<AntigravityRun> {
    if (this.draining) throw new AntigravityError("Antigravity is shutting down", 503, "api_error")
    if (((request.tools.length && request.tool_choice?.type !== "none") || hasAgImages(request.messages)) && !this.options.allowToolBridge) throw new AntigravityError("Client tools and images require explicit MERIDIAN_AGY_ALLOW_TOOL_BRIDGE=1; see the Antigravity guide")
    const reusable = forceFresh ? undefined : [...this.runs.values()].find(run => run.matches(request))
    if (reusable?.fitsContinuation(request)) {
      try { await reusable.resume(request, observe, signal); return reusable }
      catch (error) { if (!(error instanceof AgStepBudgetError)) throw error }
    }
    const reclaim = reusable ?? (this.runs.size + this.preparing >= this.maxConcurrent
      ? [...this.runs.values()].find(run => run.reclaimable) : undefined
    )
    if (this.runs.size + this.preparing >= this.maxConcurrent && !reclaim) throw new AgPoolFailure("capacity", "Antigravity process capacity is full with active requests", 5)
    // Reserve admission and claim the idle process synchronously, before waiting
    // for exit. Concurrent admissions cannot reclaim the same process or exceed capacity.
    this.preparing++
    if (reclaim) {
      reclaim.busy = true
      reclaim.abort(new AntigravityError("Idle tool process reclaimed; completed history can be replayed", 409), "reclaimed")
    }
    try {
      if (reclaim) await reclaim.settled
      await this.initialize()
      // Model discovery may be cached, subscription/provider authorization cannot be.
      await this.verifyAccount()
      if (!(await this.availableModels()).includes(request.model)) throw new AntigravityError("Unknown Antigravity model; use GET /v1/models for account model slugs")
      if (this.draining) throw new AntigravityError("Antigravity is shutting down", 503, "api_error")
      if (signal?.aborted) throw new AntigravityError("Request cancelled", 499, "api_error")
      const restored = !forceFresh && !reusable && estimateAgTokens(request, { inlineToolSchemas: this.options.inlineToolSchemas }).input_tokens + (request.max_tokens ?? 8192) + 32 <= this.historyLimits.contextBudget(request.model) ? this.nativeSessions?.claim(request) : undefined
      const run = new AntigravityRun(this, request, restored)
      if (restored) this.restored++
      this.runs.set(run.id, run)
      const cancel = () => run.abort(new AntigravityError("Request cancelled", 499, "api_error"))
      signal?.addEventListener("abort", cancel, { once: true })
      try { await run.start(observe) } finally { signal?.removeEventListener("abort", cancel) }
      return run
    } finally { this.preparing-- }
  }
  private async handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let rpcId: string | number | undefined
    try {
      const run = this.runs.get((req.url ?? "").slice(1))
      if (!run) return reply(res, 404, { error: "Unknown turn" })
      if (req.method !== "POST") return reply(res, 405, {})
      // Decode only after joining bytes: a UTF-8 character may span HTTP chunks.
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buffer.length
        if (bytes > 1024 * 1024) throw new Error("MCP body too large")
        chunks.push(buffer)
      }
      const raw = Buffer.concat(chunks, bytes).toString("utf8")
      if (req.headers.origin) return reply(res, 403, { error: "Browser origins are not allowed" })
      const rpc = rpcSchema.parse(JSON.parse(raw)); rpcId = rpc.id
      if (rpc.id === undefined) { res.writeHead(202); res.end(); return }
      let session = req.headers["mcp-session-id"]
      if (Array.isArray(session)) throw new Error("Invalid MCP session header")
      if (rpc.method === "initialize") {
        if (run.rpcSessions.size >= 64) throw new Error("Too many MCP sessions")
        session = randomUUID()
        run.rpcSessions.add(session)
      } else if (session && !run.rpcSessions.has(session)) throw new Error("Unknown MCP session")
      else if (run.rpcSessions.size && !session) throw new Error("MCP session header required after initialization")
      if (session) res.setHeader("mcp-session-id", session)
      const scopedId = session ? session + ":" + typeof rpc.id + ":" + rpc.id : rpc.id
      let result: unknown
      const catalog = agMcpCatalog(run.request, this.options.inlineToolSchemas)
      if (rpc.method === "initialize") result = { protocolVersion: rpc.params?.protocolVersion ?? "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "meridian-client-tools", version: "1" } }
      else if (rpc.method === "tools/list") result = { tools: catalog.tools }
      else if (rpc.method === "tools/call") {
        const params = toolParams.parse(rpc.params)
        if (!catalog.tools.some(tool => tool.name === params.name)) throw new Error("Unknown client tool")
        const value = await (params.name === catalog.parallel ? run.dispatchBatch(scopedId, params.arguments) : run.dispatchCall(scopedId, params.name, params.arguments))
        // CLI adds timing prose around MCP responses. An explicit JSON envelope
        // preserves the boundary between exact client bytes and harness metadata.
        result = { content: [{ type: "text", text: value.mcpText ?? await run.mcpToolText(value) }], isError: value.is_error ?? false }
      } else return reply(res, 200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } })
      reply(res, 200, { jsonrpc: "2.0", id: rpc.id, result })
    } catch (error) { reply(res, 200, { jsonrpc: "2.0", id: rpcId ?? null, error: { code: -32603, message: String(error) } }) }
  }
  close(): Promise<void> {
    this.closing ??= this.closeOnce()
    return this.closing
  }
  private async closeOnce(): Promise<void> {
    this.draining = true
    this.shutdown.abort()
    // Initialization can be awaiting account checks while close is called.
    await Promise.allSettled([this.initialization, this.statusRefresh, this.quotaCheck, this.verifying, this.checking])
    const runs = [...this.runs.values()]
    for (const run of runs) run.abort(new AntigravityError("Antigravity backend stopped", 503, "api_error"), run.active ? "failed" : "retired")
    await Promise.all([...runs.map(run => run.settled), ...this.settling])
    if (this.server) {
      const stopped = new Promise<void>((resolve, reject) => this.server!.close(error => error && "code" in error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve()))
      this.server.closeAllConnections()
      await stopped
    }
  }
}
