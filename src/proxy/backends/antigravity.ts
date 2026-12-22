import { AgCompletedAnswers, agRequestId, replayAgAnswer } from "./antigravityReplay"
import { AgResponseJobs, agEventStream, responseEvents } from "./antigravityJobs"
import { estimateAgTokens } from "./antigravityTokens"
import { isAgyClaudeModel, selectAgyClaudeModel, type AgyClaudeModelSlug } from "../effort"
import { agOpenai } from "./antigravityOpenai"
import { AgResponseStore, agResponseScope } from "./antigravityResponses"
import { AgTextStops } from "./antigravityStops"
import { providerPageHtml } from '../../telemetry/providerPage'
import { withSavedLayout } from '../../telemetry/pageLayout'
import { ICON_PATH, iconResponse } from '../../telemetry/icon'
import { providerOverview, type ProviderUsage } from '../../telemetry/providerView'
import { providerSnapshot, disabledProvider } from './providerStatus'
import { randomUUID } from "node:crypto"
import type { ProxyConfig, ProxyServer } from "../types"
import { buildRuntime } from "../buildRuntime"
import { hasValidApiKey } from "../auth"
import { headerSettingsResponse, healthHostname } from "../../headerSettings"
import { AG_VALIDATED_CLI_VERSION, AntigravityRuntime, type AntigravityRun } from "./antigravityRuntime"
import { AgStepBudgetError, type AgStepObserver } from "./antigravityStepBudget"
import { AntigravityError, AgPoolFailure, completeToolBatch, forcedAgTool, maxTokensAgInstruction, toolChoiceInstruction, blocks, latestTypedRequest, contractKey, historyKey, sameAgExecutionContract, sameAgLiveProcessContract, parseAgRequestWithMeta, resolveAgRequest, type AgBlock, type AgResult, type AgRequest } from "./antigravityProtocol"

const POOL_SESSION_PREFIX = "@meridian/claude-pool/"

function droppedToolHeaders(names: string[]): Record<string, string> {
  if (!names.length) return {}
  const sample = names.slice(0, 16)
  console.warn(`[antigravity] Dropped unsupported hosted tools: ${sample.join(", ")} (${names.length} total)`)
  return { "x-meridian-dropped-tools": sample.join(","), "x-meridian-dropped-tools-count": String(names.length) }
}

function errorResponse(error: unknown): Response {
  const e = error instanceof AntigravityError ? error : new AntigravityError(error instanceof Error ? error.message : String(error), 503, "api_error")
  return Response.json({ type: "error", error: { type: e.type, message: e.message } }, { status: e.status, headers: { ...(e.retryAfter ? { "retry-after": String(e.retryAfter) } : {}), ...(e.shouldRetry !== undefined ? { "x-should-retry": String(e.shouldRetry) } : {}) } })
}
/** Maximum request body in MiB (default 8; integers 1-256). */
export function agMaxRequestMiB(): number {
  const raw = process.env.MERIDIAN_AGY_MAX_REQUEST_MIB?.trim()
  if (!raw || !/^\d+$/.test(raw)) return 8
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 1 ? Math.min(value, 256) : 8
}
async function readBody(request: Request, limitMiB: number | null = agMaxRequestMiB()): Promise<unknown> {
  if (!request.body) throw new AntigravityError("Missing request body")
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []; let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break
      length += value.length
      if (limitMiB !== null && length > limitMiB * 1024 * 1024) { await reader.cancel(); throw new AntigravityError(`Request exceeds ${limitMiB} MiB; compact the conversation or raise MERIDIAN_AGY_MAX_REQUEST_MIB`, 413) }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch (error) {
    if (error instanceof AntigravityError) throw error
    throw new AntigravityError("Invalid JSON request body")
  } finally { reader.releaseLock() }
}

/** Milliseconds a streaming response may wait for agy's first validated deliverable output before committing to HTTP 200 (0 disables; capped at 90_000). */
export function agStreamHoldMs(): number {
  const raw = process.env.MERIDIAN_AGY_STREAM_HOLD_MS?.trim()
  if (!raw || !/^\d+$/.test(raw)) return 45_000
  const value = Number(raw)
  return Number.isSafeInteger(value) ? Math.min(value, 90_000) : 45_000
}
export type AgPoolLifecycle = {
  readonly expose: () => void
  readonly commit: () => Promise<void>
  readonly finalize: () => Promise<void>
  readonly quota: (retryAfter: number | undefined) => void
  readonly unavailable: (retryAfter: number | undefined) => void
  readonly completion: (response: Response, done: Promise<void>) => void
}

export type AgPoolRequest = {
  readonly body: Readonly<Record<string, unknown>>
  readonly effort: unknown
  readonly retainedSlug?: AgyClaudeModelSlug
  readonly sessionKey: string
  readonly signal: AbortSignal
  readonly requireToolWitness: boolean
  readonly replayOnly: boolean
  readonly forceFresh: boolean
}

export function createAntigravityServer(config: ProxyConfig, runtime = new AntigravityRuntime({ ...config.antigravity, maxConcurrent: config.antigravity?.maxConcurrent ?? config.maxConcurrent })): ProxyServer & {
  closeBackend(): Promise<void>; providerStatus(): Promise<ProviderUsage>
  preparePool?(input: AgPoolRequest): Promise<{ readonly slug: AgyClaudeModelSlug; run(lifecycle: AgPoolLifecycle): Promise<Response> } | undefined>
  /** A response, a recovery or an aborted process is still running from these tool results. */
  resultsInUse?(ids: readonly string[]): boolean
} {
  if (config.profiles?.length || config.defaultProfile) throw new Error("Antigravity does not support Claude profile configuration")
  const responses = new AgResponseStore(undefined, undefined, runtime.state)
  const completedAnswers = new AgCompletedAnswers(runtime.state)
  const responseJobs = new AgResponseJobs(responses)
  async function recoverResults(body: AgRequest, signal: AbortSignal, results: AgResult[], observe: AgStepObserver, previous?: AntigravityRun, reason: "client-context-replay" | "history-replay" = "client-context-replay", forceFresh = false): Promise<AntigravityRun> {
    // Claim before retiring the old owner: simultaneous HTTP retries must not
    // start competing replays while shutdown or account preflight is pending.
    const claimed = new Set([...results.map(result => result.tool_use_id), ...(previous?.delivered.map(call => call.id) ?? [])])
    for (const id of claimed) runtime.recoveringTools.add(id)
    try {
      if (previous) {
        previous.busy = true
        previous.abort(new AntigravityError("Pending continuation changed; replaying completed tool history", 409), "retired")
        await previous.settled
      }
      if (signal.aborted) throw new AntigravityError("Request cancelled", 499, "api_error")
      const run = await runtime.create(body, signal, observe, forceFresh)
      if (previous) run.continuation = reason
      runtime.forgetInterruptedContinuation(body)
      for (const result of results) runtime.rememberConsumedTool(result.tool_use_id)
      run.busy = true
      return run
    } finally {
      for (const id of claimed) runtime.recoveringTools.delete(id)
    }
  }
  async function selectRun(body: AgRequest, signal: AbortSignal, observe: AgStepObserver, forceFresh = false): Promise<AntigravityRun> {
    await runtime.waitForInterruptedContinuation(body)
    // Clients may append steering as text in the result message or as another
    // user message. Match the delivered assistant prefix before accepting either.
    const suffixStart = body.messages.findLastIndex(message => message.role === "assistant") + 1
    const suffix = body.messages.slice(suffixStart)
    const results = suffix.flatMap(blocks).filter(b => b.type === "tool_result")
    const owners = results.map(result => runtime.toolOwners.get(result.tool_use_id)).filter(run => run !== undefined)
    // A verified pooled batch is a continuation across the whole suffix.
    // Standalone requests still allow a new user turn over completed context.
    const continuationResults = body.meridian_session_key?.startsWith(POOL_SESSION_PREFIX) || owners.length
      || blocks(body.messages.at(-1)!).some(block => block.type === "tool_result") ? results : []
    // A consumed complete batch whose consuming response ended before any new
    // client tool call reached the client is finished history: with no live
    // owner it replays fresh below. A running consumer only needs a retry.
    const resultIds = continuationResults.map(result => result.tool_use_id)
    const busy = runtime.continuesFromResults(resultIds)
    const consumed = resultIds.some(id => runtime.hasConsumedTool(id)) && !runtime.canRetryContinuation(body)
    const replayable = !owners.length && completeToolBatch(body.messages) && resultIds.every(id => runtime.isReplayableResult(id))
    if (busy || (consumed && !replayable)) throw new AntigravityError(busy
      ? "Antigravity tool result was already consumed by a response that is still running; retry after it ends"
      : "Antigravity tool result was already consumed by a response that this history does not contain, and that response may have requested client tools. Revert the conversation to before these tool results to continue", 409, "invalid_request_error", undefined, busy)
    // A validated complete history is also a stateless recovery request. Only
    // correlate against live processes; never re-execute a tool on the client's behalf.
    if (owners.length) {
      const run = owners[0]!
      if (forceFresh || owners.some(owner => Boolean(owner.request.meridian_session_key?.startsWith(POOL_SESSION_PREFIX))
        !== Boolean(body.meridian_session_key?.startsWith(POOL_SESSION_PREFIX)))) throw new AntigravityError("Antigravity tool belongs to another execution route", 409, "invalid_request_error", undefined, false)
      if (run.busy) throw new AntigravityError("Antigravity turn already has an active response", 409, "invalid_request_error", undefined, true)
      if (results.length !== run.delivered.length || results.some(result => !run.delivered.some(call => call.id === result.tool_use_id)) || owners.some(owner => owner !== run) || historyKey(run.history) !== historyKey(body.messages.slice(0, suffixStart))) {
        if (owners.some(owner => owner !== run) || !sameAgExecutionContract(run.request, body) || runtime.options.allowNativeBrowser || runtime.options.allowNativeSubagents) {
          throw new AntigravityError("Pending Antigravity tool continuation changed its delivered history or tool batch", 409, "invalid_request_error", undefined, false)
        }
        return recoverResults(body, signal, continuationResults, observe, run, "history-replay")
      }
      if (!sameAgLiveProcessContract(run.request, body)) {
        if (!sameAgExecutionContract(run.request, body)) throw new AntigravityError("Pending Antigravity tool continuation changed its model, session or execution controls", 409, "invalid_request_error", undefined, false)
        // A fresh official process installs the new MCP catalog and deny hook.
        // The old pending call never receives a result under a changed context.
        return recoverResults(body, signal, continuationResults, observe, run)
      }
      const followup = suffix.map(message => ({ ...message, content: blocks(message).filter(b => b.type === "text" || b.type === "image" || b.type === "document" || b.type === "audio" || b.type === "video") })).filter(message => message.content.length > 0)
      if (run.request.max_tokens !== body.max_tokens) {
        followup.push({ role: "user", content: [{ type: "text", text: maxTokensAgInstruction(body.max_tokens) }] })
      }
      const choiceChanged = JSON.stringify(run.request.tool_choice) !== JSON.stringify(body.tool_choice)
      run.request.max_tokens = body.max_tokens
      run.request.tool_choice = body.tool_choice
      run.contract = contractKey(body)
      run.busy = true
      run.history = body.messages
      try {
        // The changed choice changes the MCP catalog; names-only mode restages its schema file.
        if (choiceChanged) followup.push({ role: "user", content: [{ type: "text", text: [toolChoiceInstruction(body, runtime.options.inlineToolSchemas), await run.stageToolSchemas(body)].filter(Boolean).join("\n") }] })
        if (await run.accept(results, followup, observe) === "replay") {
          return recoverResults(body, signal, continuationResults, observe, run, "history-replay")
        }
      }
      catch (error) {
        run.busy = false
        run.abort(error instanceof Error ? error : new Error(String(error)))
        throw error
      }
      return run
    }
    return recoverResults(body, signal, continuationResults, observe, undefined, "client-context-replay", forceFresh)
  }

  async function messages(request: Request, saveCompletedAnswers = true, pool?: {
    readonly body: AgRequest; readonly model: string; readonly witness: boolean; readonly lifecycle: AgPoolLifecycle
    readonly replayOnly: boolean; readonly forceFresh: boolean
  }, limitMiB: number | null = agMaxRequestMiB()): Promise<Response> {
    if (runtime.draining) throw new AntigravityError("Antigravity is shutting down", 503, "api_error")
    if (request.headers.has("x-meridian-profile")) throw new AntigravityError("Antigravity uses the current agy account; Claude profile routing is unavailable")
    const { request: body, droppedTools, budgetAdapted, effortAdapted } = pool
      ? { request: pool.body, droppedTools: [], budgetAdapted: false, effortAdapted: false }
      : await resolveAgRequest(
        await runtime.plugins.request(await readBody(request, limitMiB), request.signal),
        !!runtime.options.adaptThinkingBudgets,
        () => runtime.availableModels(),
      )
    if (!pool && body.meridian_session_key?.startsWith(POOL_SESSION_PREFIX)) throw new AntigravityError("Reserved Antigravity session namespace")
    if (request.signal.aborted) throw new AntigravityError("Request cancelled", 499, "api_error")
    const adaptationHeaders: Record<string, string> = {
      ...(budgetAdapted ? { "x-meridian-thinking-budgets": "approximate-effort" } : {}),
      ...(budgetAdapted || effortAdapted ? {
        "x-meridian-effective-model": body.model,
        ...(body.output_config?.effort ? { "x-meridian-effective-effort": body.output_config.effort } : {}),
      } : {}),
      ...droppedToolHeaders(droppedTools),
    }
    const scope = pool ? "pool:" + body.meridian_session_key : agResponseScope(request.headers)
    const canSaveAnswer = saveCompletedAnswers && !runtime.options.allowNativeBrowser && !runtime.options.allowNativeSubagents
    const requestId = pool ? runtime.state && completedAnswers.poolRequestId(body) : saveCompletedAnswers ? agRequestId(body, request.headers) : undefined
    const replayOnly = request.headers.get("x-meridian-replay-only")
    if (replayOnly !== null && (replayOnly !== "true" || !requestId || !canSaveAnswer)) throw new AntigravityError("Cache-only recovery requires an identified Anthropic request with native grants disabled")
    if (requestId && !canSaveAnswer) throw new AntigravityError("Identified retries require native browser/subagent grants to be disabled")
    await completedAnswers.wait(body, scope, requestId, request.signal)
    if (runtime.draining) throw new AntigravityError("Antigravity is shutting down", 503, "api_error")
    if (request.signal.aborted) throw new AntigravityError("Request cancelled", 499, "api_error")
    const saved = canSaveAnswer ? completedAnswers.get(body, scope, requestId) : undefined
    if (saved) {
      const calls = saved.content.filter(block => block.type === "tool_use")
      if (calls.some(call => runtime.hasConsumedTool(call.id) || runtime.recoveringTools.has(call.id) || runtime.toolOwners.get(call.id)?.busy)) throw new AntigravityError("Saved tool calls are already being answered or consumed; continue with their results", 409)
      if (pool) {
        await pool.lifecycle.commit()
        await pool.lifecycle.finalize()
      }
      return replayAgAnswer(saved, body.stream === true, adaptationHeaders)
    }
    // A saved delivery that contradicts the batch is a conflict. Missing or
    // expired proof only blocks an incomplete batch: a complete one is finished
    // client history and, without a live owner, replays fresh.
    const proof = pool?.witness ? completedAnswers.poolToolWitness(body, scope) : "match"
    if (proof === "mismatch") throw new AntigravityError("Antigravity tool calls differ from the batch it delivered", 409, "invalid_request_error", undefined, false)
    if (proof === "missing" && !completeToolBatch(body.messages)) throw new AntigravityError("Antigravity tool delivery proof is missing or expired", 409, "invalid_request_error", undefined, false)
    if (pool?.replayOnly) throw new AntigravityError("Antigravity response proof is missing or expired", 409, "invalid_request_error", undefined, false)
    if (replayOnly) throw new AntigravityError("No saved response is available for this request", 404, "not_found_error")
    const release = completedAnswers.claim(body, scope, requestId)
    let run: AntigravityRun
    let reduced = 0, beforeBytes = 0, afterBytes = 0, rejected = 0
    const observe: AgStepObserver = change => {
      reduced += change.count
      beforeBytes += change.before
      afterBytes += change.after
    }
    try {
      const newest = latestTypedRequest(body.messages)
      if (newest > body.messages.findLastIndex(message => message.role === "assistant")) {
        const message = body.messages[newest]
        if (message) {
          const bytes = blocks(message).reduce((total, block) => total + (block.type === "text" ? Buffer.byteLength(block.text) : 0), 0)
          if (bytes > runtime.promptBytes) throw new AgStepBudgetError(bytes, "prompt is too long: Antigravity user message is " + bytes + " bytes; the limit is " + runtime.promptBytes + " bytes")
        }
      }
      run = await selectRun(body, request.signal, observe, pool?.forceFresh)
    } catch (error) {
      if (error instanceof AgStepBudgetError) { rejected = 1; beforeBytes += error.bytes }
      release()
      throw error
    } finally {
      if (reduced || rejected) console.warn("[antigravity] Input budget", JSON.stringify({ reduced, rejected, beforeBytes, afterBytes }))
    }
    let completed = false, cancelledDuringResponse = false
    const cancel = () => { if (!completed) { cancelledDuringResponse = true; run.abort(new AntigravityError("Request cancelled", 499, "api_error")) } }
    request.signal.addEventListener("abort", cancel, { once: true })
    if (request.signal.aborted) cancel()
    const started = Date.now()
    const id = "msg_agy_" + randomUUID().replaceAll("-", "")
    async function consume(emit?: (event: string, value: unknown) => void, commitStream?: () => Promise<void>) {
      const content: AgBlock[] = []
      const spend = { input: 0, output: 0, cache: 0 }
      let status = 200
      let failure: string | undefined
      let textOpen = false
      let emittedTool = false
      let committedStream = false
      const ensureCommitted = async () => {
        if (!committedStream) {
          committedStream = true
          if (commitStream) await commitStream()
        }
      }
      let reason: "end_turn" | "tool_use" | "stop_sequence" = "end_turn"
      const stops = new AgTextStops(body.stop_sequences ?? [])
      const base = { id, type: "message", role: "assistant", model: pool?.model ?? body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
      let outputCommitted = false
      async function commitOutput() {
        if (outputCommitted) return
        await pool?.lifecycle.commit()
        outputCommitted = true
        if (emit) pool?.lifecycle.expose()
        emit?.("message_start", { type: "message_start", message: base })
      }
      function emitText(text: string) {
        if (!textOpen) {
          content.push({ type: "text", text: "" }); textOpen = true
          emit?.("content_block_start", { type: "content_block_start", index: content.length - 1, content_block: { type: "text", text: "" } })
        }
        const tail = content.at(-1)
        if (tail?.type === "text") tail.text += text
        emit?.("content_block_delta", { type: "content_block_delta", index: content.length - 1, delta: { type: "text_delta", text: text } })
      }
      try {
        while (true) {
          const event = await run.queue.next()
          if (run.queue.hasOutput) pool?.lifecycle.expose()
          if (event.kind === "error") {
            if (pool && event.error instanceof AgPoolFailure && event.error.kind === "provider_quota") pool.lifecycle.quota(event.error.retryAfter)
            throw event.error
          }
          if (event.kind === "usage") {
            if (event.parent) run.latestUsage = { input_tokens: event.input, output_tokens: event.output, cache_read_input_tokens: event.cache, cache_creation_input_tokens: 0 }
            spend.input += event.input; spend.output += event.output; spend.cache += event.cache
            continue
          }
          if (event.kind === "text") {
            if (pool) await commitOutput()
            if (forcedAgTool(body)) continue
            if (body.output_config?.format && body.stop_sequences?.some(stop => event.text.includes(stop))) throw new AntigravityError("A stop sequence occurs inside the structured result; truncation would violate the requested JSON schema", 422)
            const text = stops.push(event.text)
            if (text) {
              await ensureCommitted()
              emitText(text)
            }
            if (!stops.matched) continue
            reason = "stop_sequence"
            await run.stopAtSequence()
            break
          }
          if (event.kind === "tool") {
            const calls = await run.toolBatch(event.call)
            for (const call of calls) if (body.tool_choice?.type === "none" || (body.tool_choice?.type === "tool" && body.tool_choice.name !== call.name)) throw new AntigravityError("Antigravity requested a tool excluded by tool_choice", 502, "api_error")
            await ensureCommitted()
            const tail = stops.flush()
            if (tail) emitText(tail)
            if (textOpen) { emit?.("content_block_stop", { type: "content_block_stop", index: content.length - 1 }); textOpen = false }
            emittedTool = true
            const firstIndex = content.length
            content.push(...calls)
            run.markDelivered(calls)
            run.history = [...run.history, { role: "assistant", content }]
            reason = "tool_use"
            // Save the whole validated batch before exposing any client action.
            // If transport loss kills its owner, completed results can use history replay.
            await runtime.plugins.observe("onResponse", { ...base, content, stop_reason: reason, usage: run.latestUsage ?? base.usage }, request.signal)
            if (requestId) {
              const output = content.filter(block => block.type === "text" || block.type === "tool_use")
              completedAnswers.put(body, scope, { ...base, content: output, stop_reason: reason, stop_sequence: null, usage: run.latestUsage ?? base.usage }, requestId)
            }
            if (pool) {
              await commitOutput()
              await pool.lifecycle.finalize()
            }
            for (const [offset, call] of calls.entries()) {
              const index = firstIndex + offset
              emit?.("content_block_start", { type: "content_block_start", index, content_block: { ...call, input: {} } })
              emit?.("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } })
              emit?.("content_block_stop", { type: "content_block_stop", index })
            }
            break
          }
          break
        }
        if (!emittedTool) {
          if (forcedAgTool(body) && reason !== "tool_use") throw new AntigravityError("Antigravity completed without the required tool call", 502, "api_error")
          if (reason === "end_turn") {
            const tail = stops.flush()
            if (tail) {
              await ensureCommitted()
              emitText(tail)
            }
          }
          if (textOpen) { emit?.("content_block_stop", { type: "content_block_stop", index: content.length - 1 }); textOpen = false }
          await ensureCommitted()
          if (reason === "end_turn") { run.history = [...run.history, { role: "assistant", content }]; run.rememberCompleted() }
          await runtime.plugins.observe("onResponse", { ...base, content, stop_reason: reason, usage: run.latestUsage ?? base.usage }, request.signal)
          const answer = { ...base, content, stop_reason: reason, stop_sequence: stops.matched ?? null, usage: run.latestUsage ?? base.usage }
          const textContent = content.filter(block => block.type === "text")
          if (canSaveAnswer && textContent.length === content.length) completedAnswers.put(body, scope, { ...answer, content: textContent }, requestId)
          if (pool) {
            await commitOutput()
            await pool.lifecycle.finalize()
          }
          emit?.("message_delta", { type: "message_delta", delta: { stop_reason: reason, stop_sequence: stops.matched ?? null }, usage: answer.usage })
          emit?.("message_stop", { type: "message_stop" })
          run.queue.finishResponse()
          return answer
        }
        const answer = { ...base, content, stop_reason: reason, stop_sequence: stops.matched ?? null, usage: run.latestUsage ?? base.usage }
        emit?.("message_delta", { type: "message_delta", delta: { stop_reason: reason, stop_sequence: stops.matched ?? null }, usage: answer.usage })
        emit?.("message_stop", { type: "message_stop" })
        run.queue.finishResponse()
        return answer
      } catch (error) {
        if (run.queue.hasOutput) pool?.lifecycle.expose()
        status = error instanceof AntigravityError ? error.status : 502
        failure = error instanceof Error ? error.message : String(error)
        run.abort(error instanceof Error ? error : new Error(String(error)))
        throw error
      } finally {
        try {
          // Retry only exact completed-result continuations after joining a failed
          // process, before any new tool call could reach the client.
          // Native actions cannot be proven side-effect-free, so never replay them.
          const suffix = body.messages.slice(body.messages.findLastIndex(message => message.role === "assistant") + 1)
          const retryable = status === 401 || status === 408 || status === 429 || status === 499 || (status >= 500 && status < 600)
          const consumedResults = suffix.flatMap(blocks).flatMap(block => block.type === "tool_result" ? [block.tool_use_id] : [])
          // A delivered client tool call may have run without the client
          // recording it, so it revokes an earlier replayable mark too.
          try {
            if (emittedTool) for (const id of consumedResults) runtime.forgetReplayableResult(id)
            else if ((retryable || status === 200) && !runtime.options.allowNativeBrowser && !runtime.options.allowNativeSubagents)
              for (const id of consumedResults) runtime.rememberReplayableResult(id)
          } catch (error) { console.error("[antigravity] Replayable tool results could not be recorded:", String(error)) }
          if (retryable && !emittedTool && !runtime.options.allowNativeBrowser && !runtime.options.allowNativeSubagents && consumedResults.length) {
            try { await runtime.recordInterruptedAfterJoin(body, run.settled) }
            catch (error) { console.error("[antigravity] Interrupted-continuation recovery could not be recorded:", String(error)) }
          }
          const priming = run.historyUsage()
          const metric = { conversationId: run.conversationId ?? run.id, continuation: run.continuation, requestId: id, timestamp: started, durationMs: Date.now() - started, model: body.model, status, error: failure, inputTokens: spend.input + priming.input, outputTokens: spend.output + priming.output, cacheReadTokens: spend.cache + priming.cache }
          runtime.record(metric)
          await runtime.plugins.observe("onTelemetry", metric, request.signal)
        } finally {
          completed = true
          run.busy = false
          request.signal.removeEventListener("abort", cancel)
          if ((requestId || pool) && (status !== 200 || cancelledDuringResponse)) await run.settled
          release()
        }
      }
    }
    if (!body.stream) return Response.json(await consume(), { headers: adaptationHeaders })
    // Hold the 200 until agy's first validated deliverable output (or MERIDIAN_AGY_STREAM_HOLD_MS) so a
    // failure before any output (quota, auth, denied, validation, lost process) is returned as a real
    // HTTP status. Gateways only fail over and pause accounts on the status code; an error
    // event inside an already-committed 200 stream reaches the client instead.
    // Pool requests commit through their lifecycle at the first output instead.
    const holdMs = pool ? 0 : agStreamHoldMs()
    const pending: [string, unknown][] = []
    let live: ((event: string, value: unknown) => void) | undefined
    let decide!: (outcome: { error?: unknown }) => void
    const decision = new Promise<{ error?: unknown }>(resolve => { decide = resolve })
    let committed = holdMs === 0
    const commit = () => { if (!committed) { committed = true; decide({}) } }
    if (committed) decide({})
    const holdTimer = committed ? undefined : setTimeout(commit, holdMs)
    holdTimer?.unref?.()
    let goLive!: () => void
    const liveReady = new Promise<void>(resolve => { goLive = resolve })
    let cancelled = false
    let streamClosed = false
    const relay = (event: string, value: unknown) => {
      if (streamClosed || cancelled) return
      if (live) return live(event, value)
      pending.push([event, value])
    }
    const formatStreamError = (error: unknown) => ({
      type: "error",
      error: {
        type: error instanceof AntigravityError ? error.type : "api_error",
        message: String(error instanceof Error ? error.message : error),
        retry_after: error instanceof AntigravityError ? error.retryAfter : undefined,
      },
    })
    const consumed = consume(relay, async () => { commit(); await liveReady }).then(() => { commit() }, error => {
      if (!committed) { committed = true; decide({ error }); return }
      try { relay("error", formatStreamError(error)) }
      catch (emitError) { run.abort(emitError instanceof Error ? emitError : new Error(String(emitError))) }
    })
    const outcome = await decision
    clearTimeout(holdTimer)
    if (outcome.error !== undefined) throw outcome.error
    const baseMessage = { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
    let done: Promise<void> | undefined
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const emit = (event: string, value: unknown) => {
          if (cancelled || streamClosed) return
          if ((controller.desiredSize ?? 0) <= 0) {
            cancelled = true
            streamClosed = true
            const error = new AntigravityError("Streaming client is not reading; response buffer exceeded 1 MiB", 499, "api_error")
            run.abort(error); controller.error(error); throw error
          }
          const frame = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`)
          if (frame.byteLength > (controller.desiredSize ?? 0)) {
            cancelled = true
            streamClosed = true
            const error = new AntigravityError("Streaming response exceeded its buffer budget", 502, "api_error")
            run.abort(error); controller.error(error); throw error
          }
          controller.enqueue(frame)
        }
        const heartbeat = setInterval(() => { try { emit("ping", { type: "ping" }) } catch (error) { run.abort(error instanceof Error ? error : new Error(String(error))) } }, 10000)
        heartbeat.unref()
        try {
          if (!pool) emit("message_start", { type: "message_start", message: baseMessage })
          for (const [event, value] of pending.splice(0)) emit(event, value)
        } catch (error) {
          run.abort(error instanceof Error ? error : new Error(String(error)))
        }
        live = emit
        goLive()
        done = consumed.finally(() => {
          clearInterval(heartbeat)
          if (!cancelled && !streamClosed) {
            streamClosed = true
            try { controller.close() }
            catch (error) { run.abort(error instanceof Error ? error : new Error(String(error))) }
          }
        }).catch(error => {
          run.abort(error instanceof Error ? error : new Error(String(error)))
        })
      },
      cancel() { cancelled = true; streamClosed = true; cancel() },
    }, { highWaterMark: 1024 * 1024, size: chunk => chunk?.byteLength ?? 0 })
    const response = new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no", ...adaptationHeaders } })
    if (done) pool?.lifecycle.completion(response, done)
    return response
  }

  async function preparePool(input: AgPoolRequest) {
    const { body, effort, retainedSlug, sessionKey, signal, requireToolWitness } = input
    if (runtime.options.allowNativeBrowser || runtime.options.allowNativeSubagents || !isAgyClaudeModel(body.model)) return
    if (body.task_budget !== undefined || body.betas !== undefined) return
    if (body.thinking !== undefined && (typeof body.thinking !== "object" || body.thinking === null
      || !("type" in body.thinking) || body.thinking.type !== "adaptive" || "budget_tokens" in body.thinking)) return
    if (signal.aborted) return
    let catalog: readonly string[]
    try {
      await runtime.verifyAccount()
      catalog = await runtime.availableModels()
    } catch (error) {
      if (error instanceof Error) return
      throw error
    }
    const inherited = retainedSlug?.slice(retainedSlug.lastIndexOf("-") + 1)
    const slug = selectAgyClaudeModel(body.model, effort === undefined ? inherited : effort, catalog)
    if (!slug || (requireToolWitness && slug !== retainedSlug) || signal.aborted) return
    const { output_config: output, ...payload } = body
    const copy = { ...payload, model: slug, meridian_session_key: POOL_SESSION_PREFIX + sessionKey }
    if (output !== undefined) {
      if (typeof output !== "object" || output === null || Array.isArray(output)) return
      const rest = Object.fromEntries(Object.entries(output).filter(([key]) => key !== "effort"))
      if (Object.keys(rest).length) Object.assign(copy, { output_config: rest })
    }
    let parsed: AgRequest
    try {
      const result = parseAgRequestWithMeta(copy)
      if (result.droppedTools.length) return
      parsed = result.request
    } catch (error) {
      if (error instanceof AntigravityError) return
      throw error
    }
    if ((requireToolWitness || (parsed.tools.length && parsed.tool_choice?.type !== "none")) && (!runtime.state || !runtime.options.allowToolBridge)) return
    const model = body.model
    return { slug, async run(lifecycle: AgPoolLifecycle) {
      try {
        return await messages(new Request("http://internal/v1/messages", { signal }), true, {
          body: parsed, model, witness: requireToolWitness, lifecycle, replayOnly: input.replayOnly, forceFresh: input.forceFresh,
        })
      } catch (error) {
        if (error instanceof AgPoolFailure && error.kind !== "provider_quota") lifecycle.unavailable(error.retryAfter)
        return errorResponse(error)
      }
    } }
  }

  async function providerStatus(): Promise<ProviderUsage> {
    const { quota, models, error, loading } = runtime.providerFacts()
    return { id: 'antigravity', name: 'Antigravity', enabled: true, status: runtime.draining ? 'draining' : error ? 'unavailable' : loading ? 'loading' : 'healthy', endpoint: config.backend === 'combined' ? '/antigravity/v1/messages' : '/v1/messages', error, models,
      capabilities: [
        { name: 'Conversation reuse', status: runtime.options.reuseConversations === false ? 'Disabled' : 'Available', detail: 'Exact continuations reuse a live CLI conversation. ' + (runtime.nativeSessions ? 'Completed text and client-tool sessions can restore after restart. ' : 'Restarts replay history. ') + 'Edits, expired sessions and ineligible native contexts replay history; cache hits depend on the provider.' },
        { name: 'Client tools', status: runtime.options.allowToolBridge ? 'Available' : 'Disabled', detail: 'Parallel batches, exact result correlation and client-side approval. Native actions have separate operator controls.' },
        { name: 'Native browser', status: runtime.options.allowNativeBrowser ? 'Operator enabled' : 'Disabled', detail: 'Isolated Chrome via Chrome DevTools MCP 1.9.0; requires both installed locally. Native actions bypass client approval dialogs.' },
        { name: 'Native subagents', status: runtime.options.allowNativeSubagents ? 'Operator enabled' : 'Disabled', detail: 'Self/research agents inherit the guarded workspace and enabled client tools. Browser delegation requires its separate grant.' },
        { name: 'OpenAI clients', status: 'Available', detail: 'Chat Completions and Responses with adapted media, namespaced/custom tools, JSON and streaming. Background Responses support polling and cancellation. Response IDs can continue recent stored turns; storage is bounded to 30 minutes. ' + (runtime.state ? 'Snapshots survive restarts.' : 'Snapshots clear on restart; set MERIDIAN_AGY_STATE_PATH for persistence.') + '' },
        { name: 'Documents and media', status: 'Local dependencies', detail: 'PDF pages use Poppler. Audio uses local Whisper; video uses sampled frames and a transcript. These are adapted inputs, not native multimodal understanding.' },
        { name: 'Token controls', status: 'Limited', detail: 'Token counts are estimates; output budgets are advisory. Exact token caps, numeric thinking budgets, sampling controls and native reasoning blocks are unavailable.' },
      ],
      activity: runtime.activity(), accounts: [{ id: 'Antigravity account', active: true, ...quota }] }
  }
  const dispatch = async (request: Request): Promise<Response> => {
    try {
      const path = new URL(request.url).pathname
      if (!["/health", "/readyz", "/livez"].includes(path) && !hasValidApiKey(request.headers)) throw new AntigravityError("Invalid or missing API key", 401, "authentication_error")
      if (["GET", "PUT"].includes(request.method) && path === "/settings/api/header") return headerSettingsResponse(request)
      if (request.method === "GET" && path === "/build-status") return buildRuntime.local ? Response.json(buildRuntime.status(), { headers: { "Cache-Control": "no-store" } }) : new Response("Not found", { status: 404 })
      if (request.method === 'GET' && ['/', '/providers'].includes(path)) return new Response(withSavedLayout(providerPageHtml), { headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (request.method === 'GET' && path === ICON_PATH) { const icon = iconResponse(); if (icon) return icon }
      if (request.method === 'GET' && ['/providers/status', '/providers/view'].includes(path)) {
        const data = providerSnapshot([disabledProvider('claude'), await providerStatus()])
        const filter = new URL(request.url).searchParams.get('provider')
        return path.endsWith('/status') ? Response.json(data) : new Response(providerOverview(data, filter === 'claude' || filter === 'antigravity' ? filter : 'all'), { headers: { 'content-type': 'text/html; charset=utf-8' } })
      }
      if (request.method === 'GET' && path === '/telemetry/native-tools') return Response.json(runtime.nativeActivity)
      if (request.method === 'GET' && path === '/telemetry/requests') return Response.json(runtime.requests.map(r => ({ ...r, provider: 'antigravity', totalDurationMs: r.durationMs, cacheReadInputTokens: r.cacheReadTokens, adapter: 'antigravity', profileId: 'agy-account', tokens: { input: r.inputTokens, output: r.outputTokens, cacheRead: r.cacheReadTokens } })))
      if (request.method === 'GET' && path === '/telemetry/summary') return Response.json({ totalRequests: runtime.totals.requests, errorCount: runtime.totals.errors, tokenUsage: { totalInputTokens: runtime.totals.inputTokens, totalOutputTokens: runtime.totals.outputTokens, totalCacheReadTokens: runtime.totals.cacheReadTokens } })
      if (request.method === 'GET' && path === '/v1/usage/quota/all') return Response.json({ profiles: [{ id: 'agy-account', ...runtime.providerFacts().quota }] })
      if (request.method === 'GET' && path === '/profiles/list') return Response.json({ profiles: [{ id: 'agy-account', type: 'Antigravity', isActive: true }], activeProfile: 'agy-account' })
      if (request.method === 'GET' && path === '/plugins/list') { await runtime.plugins.init(); return Response.json(runtime.plugins.list()) }
      if (request.method === 'GET' && path === '/telemetry/logs') return Response.json([])
      if (request.method === 'GET' && path === '/settings/api/features') return Response.json({})
      if (request.method === "GET" && path === "/livez") return Response.json({ status: "alive" })
      if (request.method === "GET" && ["/health", "/readyz"].includes(path)) {
        if (runtime.draining) return Response.json({ status: "draining" }, { status: 503 })
        await runtime.initialize()
        await runtime.verifyAccount()
        return Response.json({ status: "healthy", version: config.version ?? "unknown", build: buildRuntime.info(config.version ?? "unknown"), backend: "antigravity", experimental: process.platform !== "darwin", support: { tier: process.platform === "darwin" ? "supported" : "preview", cliVersion: runtime.cliVersion, verifiedCliVersion: AG_VALIDATED_CLI_VERSION }, mode: "passthrough", auth: { provider: "agy-account", verification: "cli-configuration" }, capabilities: { text: true, tools: !!runtime.options.allowToolBridge, images: !!runtime.options.allowToolBridge, urlImages: !!runtime.options.allowToolBridge, documents: "local-poppler", audio: "local-whisper", video: "local-frames-and-transcript", nativeReasoning: false, nativeBrowser: !!runtime.options.allowNativeBrowser, nativeSubagents: !!runtime.options.allowNativeSubagents, structuredOutput: true, stopSequences: "text", forcedToolChoice: !!runtime.options.allowToolBridge, persistentResume: runtime.nativeSessions && runtime.options.reuseConversations !== false ? "completed-text-and-client-tools" : false, conversationReuse: runtime.options.reuseConversations !== false ? "live-process" : false, parallelTools: true, tokenCounting: "estimate", openai: ["chat-completions", "responses"], responseStorage: runtime.state ? "durable-30m-bounded" : "process-local-30m-bounded", toolResultRecovery: "history-replay", idleToolReclamation: true, maxTokens: "advisory", thinkingBudgets: !!runtime.options.adaptThinkingBudgets ? "approximate-gemini-effort" : false }, processes: runtime.runs.size, activeProcesses: [...runtime.runs.values()].filter(run => run.active).length, pendingToolProcesses: [...runtime.runs.values()].filter(run => run.delivered.length > 0).length, stateError: runtime.stateError, preparing: runtime.preparing, reclaimed: runtime.reclaimed, reused: runtime.reused, restored: runtime.restored, completed: runtime.completed, failed: runtime.failed })
      }
      if (request.method === "GET" && path === "/v1/models") {
        const models = await runtime.availableModels()
        return Response.json({ object: "list", data: models.map(id => ({ id, type: "model", object: "model", display_name: id, owned_by: "antigravity" })), has_more: false, first_id: models[0], last_id: models.at(-1) })
      }
      if (request.method === "POST" && path === "/v1/messages/count_tokens") {
        const { request: parsed, droppedTools } = parseAgRequestWithMeta(await readBody(request), runtime.options.adaptThinkingBudgets)
        return Response.json(estimateAgTokens(parsed, { inlineToolSchemas: runtime.options.inlineToolSchemas }), {
          headers: {
            "x-meridian-token-count": "estimate",
            ...droppedToolHeaders(droppedTools),
          },
        })
      }
      if (request.method === "POST" && path === "/v1/responses/input_tokens") {
        const limitMiB = agMaxRequestMiB()
        return await agOpenai(request, await readBody(request, limitMiB), true, request => messages(request, false, undefined, null), responses, responseJobs, { countTokens: true, maxRequestMiB: limitMiB, inlineToolSchemas: runtime.options.inlineToolSchemas })
      }
      const storedResponse = /^\/v1\/responses\/(resp_agy_[a-f0-9]{32})(?:\/(input_items|cancel))?$/.exec(path)
      if (storedResponse) {
        const id = storedResponse[1]!, operation = storedResponse[2]
        const scope = agResponseScope(request.headers)
        const params = new URL(request.url).searchParams
        if (request.method === 'POST' && operation === 'cancel') return Response.json(await responseJobs.cancel(id, scope))
        if (request.method === 'DELETE' && !operation) {
          const current = responses.get(id, scope)
          if (current.response.background === true) await responseJobs.cancel(id, scope)
          return Response.json(responses.delete(id, scope))
        }
        if (request.method === 'GET') {
          const current = responses.get(id, scope)
          if (operation === 'input_items') {
            if ([...params.keys()].some(key => !['limit', 'order', 'after', 'before'].includes(key))) throw new AntigravityError('Unsupported input_items query option')
            const limit = Number(params.get('limit') ?? 20), order = params.get('order') ?? 'desc'
            if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !['asc', 'desc'].includes(order)) throw new AntigravityError('Invalid input_items limit/order')
            let items = current.input.map((value, index) => ({ ...Object(value), id: typeof Object(value).id === 'string' ? String(Object(value).id) : `item_${id}_${index}`, type: Object(value).type ?? 'message' }))
            if (order === 'desc') items.reverse()
            for (const direction of ['after', 'before']) {
              const cursor = params.get(direction)
              if (cursor) { const index = items.findIndex(item => item.id === cursor); if (index < 0) throw new AntigravityError('Unknown input_items cursor'); items = direction === 'after' ? items.slice(index + 1) : items.slice(0, index) }
            }
            const data = items.slice(0, limit)
            return Response.json({ object: 'list', data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: items.length > limit }, { headers: { 'cache-control': 'no-store' } })
          }
          if (operation) throw new AntigravityError('Unsupported response operation')
          if ([...params.keys()].some(key => !['stream', 'starting_after'].includes(key))) throw new AntigravityError('Unsupported response query option')
          if (params.has('stream') && !['true', 'false'].includes(params.get('stream')!)) throw new AntigravityError('stream must be true or false')
          const after = Number(params.get('starting_after') ?? -1)
          if (!Number.isInteger(after) || after < -1 || (params.has('starting_after') && params.get('stream') !== 'true')) throw new AntigravityError('starting_after requires stream=true and an integer cursor')
          if (params.get('stream') === 'true') return current.response.background === true ? responseJobs.stream(id, scope, after, request.signal) : agEventStream(current.events ?? responseEvents(current.response), after)
          return Response.json(current.response, { headers: { 'cache-control': 'no-store' } })
        }
      }
      if (request.method === "POST" && ["/v1/chat/completions", "/v1/responses"].includes(path)) {
        const limitMiB = agMaxRequestMiB()
        return await agOpenai(request, await readBody(request, limitMiB), path === "/v1/responses", request => messages(request, false, undefined, null), responses, responseJobs, { maxRequestMiB: limitMiB })
      }
      if (request.method === "POST" && ["/v1/messages", "/messages"].includes(path)) return await messages(request)
      return errorResponse(new AntigravityError("Endpoint unavailable on the Antigravity backend", 404, "not_found_error"))
    } catch (error) { return errorResponse(error) }
  }
  const fetch = async (request: Request): Promise<Response> => {
    const response = await dispatch(request)
    if (request.method !== "GET" || new URL(request.url).pathname !== "/health") return response
    // Keep the provider's healthy/draining/error contract intact. Re-read
    // consent after its asynchronous account check and JSON body have settled.
    const payload = await response.json() as Record<string, unknown>
    const headers = new Headers(response.headers)
    headers.set("Cache-Control", "no-store")
    return Response.json({ ...payload, ...healthHostname() }, { status: response.status, headers })
  }
  return {
    app: { fetch }, config, providerStatus, preparePool, resultsInUse: ids => runtime.continuesFromResults(ids),
    initPlugins: () => runtime.initialize(),
    beginDrain: () => { runtime.draining = true },
    forceAbortInFlight: () => { for (const run of runtime.runs.values()) run.abort(new Error("Backend shutting down")) },
    getInFlightCount: () => [...runtime.runs.values()].filter(run => run.active).length,
    closeBackend: async () => { try { await responseJobs.close(); await runtime.close() } finally { await completedAnswers.drain(); responses.clear(); completedAnswers.clear(); runtime.state?.close() } },
  }
}
