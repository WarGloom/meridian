import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AntigravityRuntime } from "../proxy/backends/antigravityRuntime"
import { createAntigravityServer } from "../proxy/backends/antigravity"
import { blocks, parseAgRequest, renderAgPrompt, type AgMessage } from "../proxy/backends/antigravityProtocol"
import { agTextTokenWeight, estimateAgTextTokens, estimateAgTokens } from "../proxy/backends/antigravityTokens"
import { planAgSplit } from "../proxy/backends/antigravityHistory"
import { assertAgStep } from "../proxy/backends/antigravityStepBudget"
import { DEFAULT_PROXY_CONFIG } from "../proxy/types"
import { agNativeTools } from "../proxy/backends/antigravityNative"

const executable = fileURLToPath(new URL("./fixtures/agy-cli.cjs", import.meta.url))
const cleanup: (() => Promise<void>)[] = []
const saved = { ...process.env }
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(saved)])) if (key.startsWith("MERIDIAN_AGY_")) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})
const tools = [{ name: "lookup", input_schema: { type: "object", properties: { key: { type: "string" } } } }]
const text = (content: string): AgMessage => ({ role: "user", content })
const assistant = (content: string): AgMessage => ({ role: "assistant", content })
const historicalPairs = (count: number, payload: string): AgMessage[] =>
  Array.from({ length: count }, (_, i): AgMessage[] => [
    { role: "assistant", content: [{ type: "tool_use", id: `tool_${i}`, name: "lookup", input: { key: String(i) } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `tool_${i}`, content: payload }] },
  ]).flat()
const unpack = (prompt: string): AgMessage[] => JSON.parse(prompt.split("Client conversation:\n").at(-1)!.split("\n\n[End of historical data.")[0]!)
function expectPairs(messages: AgMessage[]) {
  const pending = new Set<string>()
  for (const message of messages) for (const block of blocks(message)) {
    if (block.type === "tool_use") pending.add(block.id)
    if (block.type === "tool_result") expect(pending.delete(block.tool_use_id)).toBe(true)
  }
  expect(pending.size).toBe(0)
}

async function fixture(priming?: string, persist = false, inlineToolSchemas = true, allowNativeSubagents = false) {
  const directory = await mkdtemp(join(tmpdir(), "agy-context-budget-"))
  const path = join(directory, "steps.jsonl")
  const runtime = new AntigravityRuntime({ executable, allowToolBridge: true, turnTimeoutMs: 5000, inlineToolSchemas, allowNativeSubagents, statePath: persist ? join(directory, "state.sqlite") : undefined })
  runtime.childEnv.AGY_FIXTURE_CONTEXT_LOG = path
  if (priming) runtime.childEnv.AGY_FIXTURE_CONTEXT_PRIMING = priming
  const backend = createAntigravityServer({ ...DEFAULT_PROXY_CONFIG, backend: "antigravity" }, runtime)
  cleanup.push(backend.closeBackend, () => rm(directory, { recursive: true, force: true }))
  const send = (messages: unknown[], overrides: object = {}) => backend.app.fetch(new Request("http://local/v1/messages", {
    method: "POST", body: JSON.stringify({ model: "fixture-model", tools, max_tokens: 128, messages, ...overrides }),
  }))
  const steps = async (): Promise<{ pid: number; prompt: string; agent?: string }[]> =>
    (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line))
  return { send, steps, runtime }
}

describe("Antigravity context budgeting", () => {
  it("marks only a compactable restored step overflow for client compaction", () => {
    expect(() => assertAgStep("x", { bytes: 0, tokens: 1 }, true)).toThrow(/^prompt is too long:/)
    expect(() => assertAgStep("x", { bytes: 0, tokens: 1 })).toThrow(/^Antigravity input step is/)
    expect(() => assertAgStep("x", { bytes: 1, tokens: 0 }, true)).toThrow(/^prompt is too long:/)
    expect(() => assertAgStep("x", { bytes: 1, tokens: 0 })).toThrow(/^Antigravity input step exceeds/)
  })

  it("rejects a split replay marker without exposing it in streaming output", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture("final-marker")
    const response = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")], { stream: true })
    const body = await response.text()
    expect(body).toContain("Antigravity returned only a history acknowledgement")
    expect(body).not.toContain("MERIDIAN_REPLAY_")
    expect(body).toContain("invalid_request_error")
    const frames = await steps()
    const marker = frames[0]!.prompt.match(/MERIDIAN_REPLAY_[a-f0-9]{32}/)![0]
    for (const frame of frames) expect(JSON.stringify(unpack(frame.prompt))).not.toContain(marker)
  })

  it("returns a non-retryable invalid request for a sole replay marker", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send } = await fixture("final-marker")
    const response = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
    const body = await response.json() as { error: { type: string; message: string } }
    expect(response.status).toBe(502)
    expect(response.headers.get("x-should-retry")).toBe("false")
    expect(body.error).toEqual({ type: "invalid_request_error", message: "Antigravity returned only a history acknowledgement" })
  })

  it("preserves an ordinary ACK response after replay", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send } = await fixture("final-ack")
    const response = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
    const body = await response.json() as { content: { type: string; text: string }[] }
    expect(body.content).toEqual([{ type: "text", text: "ACK" }])
  })

  for (const mode of ["final-prefix", "final-marker-content"] as const) {
    it(`preserves real response text for ${mode}`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const response = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      const body = await response.json() as { content: { text: string }[] }
      const marker = (await steps())[0]!.prompt.match(/MERIDIAN_REPLAY_[a-f0-9]{32}/)![0]
      expect(body.content.map(block => block.text).join("")).toBe(mode === "final-prefix" ? marker.slice(0, 12) : marker + " actual answer")
    })
  }
  it("preserves marker text before a real client tool call", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture("final-marker-tool")
    const response = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("CURRENT_TAIL")])
    const body = await response.json() as { content: { type: string; text?: string; name?: string }[] }
    const marker = (await steps())[0]!.prompt.match(/MERIDIAN_REPLAY_[a-f0-9]{32}/)![0]
    expect(body.content.map(block => block.type)).toEqual(["text", "tool_use"])
    expect(body.content[0]?.text).toBe(marker)
    expect(body.content[1]?.name).toBe("lookup")
  })
  it("submits large catalog-backed inputs on cold and warm turns", async () => {
    const { send, steps } = await fixture(undefined, false, false)
    const overrides = { system: "s".repeat(151_000), tools: [{ name: "lookup", input_schema: { type: "object", properties: { key: { type: "string", description: "d".repeat(76_000) } } } }] }
    const first = [text("SKIP_TOOLS first")]
    const response = await send(first, overrides)
    expect(response.status).toBe(200)
    const answer = await response.json() as { content: { text: string }[] }
    const next = await send([...first, assistant(answer.content[0]!.text), text("SKIP_TOOLS second")], overrides)
    expect(next.status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).toBe(frames[0]!.pid)
    for (const frame of frames) {
      expect(Buffer.byteLength(frame.prompt)).toBeLessThanOrEqual(190_000)
      expect(frame.prompt).not.toContain("d".repeat(100))
      expect(frame.prompt).toContain('"lookup"')
    }
  })
  it("defaults to one bounded cold input with intact tool pairs when there is no system text", async () => {
    const { send, steps } = await fixture()
    const result = await send([text("EARLIEST"), ...historicalPairs(48, "\u6f22".repeat(1700)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    const prompts = await steps()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.prompt).toContain("CURRENT_TAIL")
    expect(prompts[0]!.prompt).toContain("omitted")
    expect(Buffer.byteLength(prompts[0]!.prompt)).toBeLessThanOrEqual(190000)
    expect(estimateAgTextTokens(prompts[0]!.prompt)).toBeLessThanOrEqual(52000)
    expectPairs(unpack(prompts[0]!.prompt))
  })

  it("keeps the user's goal when a long run of short tool pairs has no newer typed request", async () => {
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "5000"
    const { send, steps } = await fixture()
    const result = await send([text("ORIGINAL_GOAL"), ...historicalPairs(64, "short result")])
    expect(result.status).toBe(200)
    const frames = await steps()
    const messages = unpack(frames[0]!.prompt)
    expect(frames).toHaveLength(1)
    expect(Buffer.byteLength(frames[0]!.prompt)).toBeLessThanOrEqual(5000)
    expect(frames[0]!.prompt).toContain("ORIGINAL_GOAL")
    expect(frames[0]!.prompt).toContain("tool_63")
    expect(frames[0]!.prompt).not.toContain("tool_0")
    expectPairs(messages)
  })

  it("restarts at the estimated warm context cap, then resumes with only new input", async () => {
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "16000"
    const { send, steps } = await fixture()
    const messages: AgMessage[] = []
    for (let i = 0; i < 7; i++) {
      messages.push(text(i === 6 ? "SKIP_TOOLS tiny continuation" : `SKIP_TOOLS turn-${i} ` + "a".repeat(10000)))
      const response = await send(messages)
      expect(response.status).toBe(200)
      const answer = await response.json() as { content: { text: string }[] }
      messages.push(assistant(answer.content[0]!.text))
    }
    const frames = await steps()
    expect(frames).toHaveLength(7)
    expect(frames[0]!.pid).toBe(frames[1]!.pid)
    expect(frames[0]!.prompt).toContain("The JSON below is the client's conversation history.")
    expect(unpack(frames[1]!.prompt)).toHaveLength(1)
    expect(frames[1]!.prompt).toContain("The JSON below contains new messages for this ongoing client conversation.")
    expect(frames[1]!.prompt).toContain("completed tool calls in the same Antigravity conversation are part of the client's history")
    expect(frames[5]!.pid).not.toBe(frames[0]!.pid)
    expect(frames[6]!.pid).toBe(frames[5]!.pid)
    expect(unpack(frames[6]!.prompt)).toEqual([{ role: "user", content: [{ type: "text", text: "SKIP_TOOLS tiny continuation" }] }])
  })

  it("allows opt-in multi-step cold replay without system text", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps, runtime } = await fixture()
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    const reply = await result.json() as { content: { type: string; text: string }[]; usage: { input_tokens: number } }
    expect(reply.content).toEqual([{ type: "text", text: "READY" }])
    expect(reply.usage.input_tokens).toBe(120)
    const frames = await steps()
    expect(frames.length).toBeGreaterThan(1)
    expect(new Set(frames.map(frame => frame.pid)).size).toBe(1)
    for (const frame of frames.slice(0, -1)) {
      expect(frame.prompt).toStartWith("History loading step.")
      expect(Buffer.byteLength(frame.prompt)).toBeLessThanOrEqual(180000)
      expectPairs(unpack(frame.prompt))
    }
    expect(frames.at(-1)!.prompt).toContain("CURRENT_TAIL")
    expect(runtime.requests[0]!.inputTokens).toBe(120 + 100 * (frames.length - 1))
  })

  it("retains the complete newest request when the history step cap requires trimming", async () => {
    process.env.MERIDIAN_AGY_HISTORY_MAX_STEPS = "1"
    const { send, steps } = await fixture()
    const newest = text("SKIP_TOOLS newest " + "n".repeat(40_000) + " intact tail")
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24_000)), assistant("Done"), newest], { system: "Client instructions" })
    expect(result.status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(1)
    expect(frames[0]?.agent).toEndWith("Client instructions\n")
    const messages = unpack(frames[0]!.prompt)
    expect(messages.at(-1)).toEqual({ ...newest, content: blocks(newest) })
    expectPairs(messages)
  })

  it("carries the current goal and the latest tool batch into the final input", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture("silent")
    const result = await send([text("CURRENT_GOAL"), ...historicalPairs(12, "x".repeat(24000))])
    expect(result.status).toBe(200)
    const frames = await steps()
    expect(frames.length).toBeGreaterThan(1)
    expect(frames.slice(0, -1).every(frame => !frame.prompt.includes("CURRENT_GOAL"))).toBe(true)
    const final = unpack(frames.at(-1)!.prompt)
    expect(final[0]).toEqual({ role: "user", content: [{ type: "text", text: "CURRENT_GOAL" }] })
    expect(frames.at(-1)!.prompt).toContain("tool_11")
    expectPairs(final)
  })

  it("delivers large system text once as agent instructions so a large newest message fits unreduced", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture(undefined, false, false)
    const system = "SYSTEM_HEAD " + "s".repeat(150_000) + " SYSTEM_TAIL"
    const completion = "SKIP_TOOLS COMPLETION_HEAD " + "c".repeat(40_000) + " COMPLETION_TAIL"
    const result = await send([text("EARLIEST"), ...historicalPairs(6, "x".repeat(24000)), assistant("Done"), text(completion)], { system })
    expect(result.status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(2)
    expect(new Set(frames.map(frame => frame.pid)).size).toBe(1)
    for (const frame of frames) {
      expect(Buffer.byteLength(frame.prompt)).toBeLessThanOrEqual(180000)
      expect(frame.prompt).not.toContain("SYSTEM_HEAD")
      expect(frame.agent).toEndWith("\n\n" + system + "\n")
    }
    expect(unpack(frames.at(-1)!.prompt)).toEqual([{ role: "user", content: [{ type: "text", text: completion }] }])
  })

  it("preserves a historical report verbatim in default cold replay after a system change", async () => {
    delete process.env.MERIDIAN_AGY_CHUNKED_HISTORY
    const { send, steps } = await fixture(undefined, false, false)
    const prior = [text("SKIP_TOOLS gather evidence"), ...historicalPairs(6, "r".repeat(24_000)), text("Wait for the report")]
    const first = await send(prior, { system: "Prior instructions" })
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ content: [{ type: "text", text: "READY" }] })

    const report = '<background-result kind="subagent" state="completed">\n' + "c".repeat(40_000) + "\n</background-result>"
    const newest = text("SKIP_TOOLS reconcile the report with the six tool results")
    const messages = [...prior, assistant("READY"), text(report), newest]
    const system = "Updated instructions\n" + "s".repeat(149_000) + "\nLast instruction: résumé."
    const result = await send(messages, { system })
    expect(result.status).toBe(200)

    const [previous, ...frames] = await steps()
    const replay = frames.map(frame => unpack(frame.prompt))
    const delivered = replay.flat()
    expect(delivered.flatMap(blocks).some(block => block.type === "text" && block.text === report)).toBe(true)
    expect(frames).toHaveLength(3)
    expect(new Set(frames.map(frame => frame.pid)).size).toBe(1)
    for (const frame of frames) {
      expect(frame.pid).not.toBe(previous?.pid)
      expect(Buffer.byteLength(frame.prompt)).toBeLessThanOrEqual(180_000)
      expect(frame.agent).toEndWith("\n\n" + system + "\n")
    }
    for (const chunk of replay) expectPairs(chunk)
    expect(replay.at(-1)).toEqual([{ ...newest, content: blocks(newest) }])
    expect(delivered).toEqual(messages.map(message => ({ ...message, content: blocks(message) })))
  })

  it("keeps under-limit requests unreduced and unchanged without system text", async () => {
    const { send, steps } = await fixture(undefined, false, false)
    const messages: AgMessage[] = [{ role: "user", content: [{ type: "text", text: "SKIP_TOOLS small request" }] }]
    expect((await send(messages)).status).toBe(200)
    const system = [{ type: "text", text: "SHORT_SYSTEM" }, { type: "text", text: "SECOND_BLOCK" }]
    expect((await send(messages, { system })).status).toBe(200)
    const [plain, instructed] = await steps()
    expect(plain?.agent).toBeUndefined()
    const reference = plain?.prompt.match(/^Meridian tool schema file \(a Meridian attachment\): .+$/m)?.[0]
    expect(reference).toBeDefined()
    expect(plain?.prompt).toBe(renderAgPrompt(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages, system: reference }), [], { inlineToolSchemas: false }))
    expect(instructed?.prompt).not.toContain("SHORT_SYSTEM")
    expect(instructed?.agent).toEndWith("\n\nSHORT_SYSTEM\nSECOND_BLOCK\n")
    expect(instructed && unpack(instructed.prompt)).toEqual(messages)
  })

  it("fails before sending input when agy selects a different agent", async () => {
    const { send, steps, runtime } = await fixture()
    runtime.childEnv.AGY_FIXTURE_SELECTED_AGENT = "default"
    const result = await send([text("SKIP_TOOLS")], { system: "Required instructions" })
    expect(result.status).toBe(502)
    expect(await resultMessage(result)).toContain("did not select the Meridian client agent")
    await expect(steps()).rejects.toThrow("ENOENT")
  })

  it("fits the newest request within the context left after loading agent instructions", async () => {
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "13000"
    const { send, steps } = await fixture()
    const system = "s".repeat(40_000)
    const newest = text("SKIP_TOOLS current")
    expect((await send([text("o".repeat(15_000)), assistant("finished"), newest], { system })).status).toBe(200)
    const [frame] = await steps()
    expect(frame && unpack(frame.prompt).at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "SKIP_TOOLS current" }] })
    expect(estimateAgTextTokens((frame?.prompt ?? "") + system) + 32 + 128).toBeLessThanOrEqual(13_000)
  })

  for (const mode of ["rpc", "tool-frame", "no-marker"] as const) {
    it(`enforces the priming boundary for ${mode}`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      if (mode === "rpc") {
        expect(result.status).toBe(200)
        const reply = await result.json() as { content: { type: string; text: string }[] }
        expect(reply.content).toEqual([{ type: "text", text: "READY" }])
      } else {
        expect(result.status).toBe(502)
        expect(result.headers.get("x-should-retry")).toBe("false")
        const body = await result.json() as { error: { type: string; message: string } }
        expect(body.error.type).toBe("invalid_request_error")
        expect(await steps()).toHaveLength(1)
      }
    })
  }

  for (const mode of ["unknown-tool", "unknown-tool-only"] as const) {
    it(`tolerates a pre-hook unknown-tool validation rejection during history loading (${mode}) when audit proves zero allowed actions`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      expect(result.status).toBe(200)
      const reply = await result.json() as { content: { type: string; text: string }[] }
      expect(reply.content).toEqual([{ type: "text", text: "READY" }])
      expect((await steps()).length).toBeGreaterThan(1)
    })
  }

  for (const mode of [
    "unknown-tool-with-output",
    "unknown-tool-mismatched-name",
    "unknown-tool-runtime-error",
    "unknown-tool-different-step-index",
    "unknown-tool-audit-allowed",
  ] as const) {
    it(`fails closed on ${mode} during history loading`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      expect(result.status).toBe(502)
      expect(result.headers.get("x-should-retry")).toBe("false")
      const body = await result.json() as { error: { type: string; message: string } }
      expect(body.error.type).toBe("invalid_request_error")
      expect(body.error.message).toContain("step_type=tool")
      expect(body.error.message).toContain("tool_name=execute")
      expect(await steps()).toHaveLength(1)
    })
  }

  for (const mode of ["denied-tool", "race-denied-tool"] as const) {
    it(`tolerates a hook-denied tool attempt during history loading (${mode}) when audit proves zero allowed actions`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      expect(result.status).toBe(200)
      const reply = await result.json() as { content: { type: string; text: string }[] }
      expect(reply.content).toEqual([{ type: "text", text: "READY" }])
      expect((await steps()).length).toBeGreaterThan(1)
    })
  }

  for (const mode of ["subagent-frame", "audit-allowed"] as const) {
    it(`fails closed on ${mode} during history loading with non-retryable diagnostic error`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      expect(result.status).toBe(502)
      expect(result.headers.get("x-should-retry")).toBe("false")
      const body = await result.json() as { error: { type: string; message: string } }
      expect(body.error.type).toBe("invalid_request_error")
      expect(body.error.message).toContain(mode === "subagent-frame" ? "step_type=subagent" : "step_type=tool")
      expect(body.error.message).toContain(mode === "subagent-frame" ? "tool_name=browser" : "tool_name=lookup")
      expect(await steps()).toHaveLength(1)
    })
  }

  it("emits non-retryable invalid_request_error in committed SSE stream on fatal history-loading action", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    process.env.MERIDIAN_AGY_STREAM_HOLD_MS = "0"
    const { send } = await fixture("subagent-frame")
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")], { stream: true })
    expect(result.status).toBe(200)
    const sse = await result.text()
    expect(sse).toContain("event: error")
    expect(sse).toContain(`"type":"invalid_request_error"`)
    expect(sse).toContain("step_type=subagent")
    expect(sse).toContain("tool_name=browser")
  })

  it("rejects a dense warm input that fits the byte guard but exceeds the step estimate", async () => {
    const { send, steps } = await fixture()
    expect((await send([text("SKIP_TOOLS first")])).status).toBe(200)
    const result = await send([text("SKIP_TOOLS first"), assistant("READY"), text("\u6f22".repeat(20000))])
    expect(result.status).toBe(400)
    expect(await steps()).toHaveLength(1)
  })

  it.each([false, true])("delivers an oversized live batch intact and in order (native grant: %s)", async native => {
    const { send, steps, runtime } = await fixture(undefined, false, true, native)
    const messages = [text("PARALLEL2 Run lookup")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    const reply = await first.json() as { content: Extract<ReturnType<typeof blocks>[number], { type: "tool_use" }>[] }
    const calls = reply.content.filter(block => block.type === "tool_use")
    expect(calls.map(call => call.name)).toEqual(["lookup", "lookup"])
    const large = "HEAD!" + "😀".repeat(80000) + "!TAIL"
    const result = await send([...messages, { role: "assistant", content: reply.content }, {
      role: "user", content: calls.map((call, index) => ({ type: "tool_result", tool_use_id: call.id, content: index === 0 ? large : "SMALL_RESULT" })),
    }])
    expect(result.status).toBe(200)
    const answer = (await result.json() as { content: { text: string }[] }).content.map(block => block.text).join("")
    expect(answer).toBe(large + "|SMALL_RESULT")
    expect(answer.isWellFormed()).toBe(true)
    expect(await steps()).toHaveLength(1)
    expect(runtime.requests[0]?.continuation).toBe("tool-result")
  })

  it("rejects the newest oversized message but fits it as historical input on the next request", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture("silent")
    const first = text("SKIP_TOOLS first")
    expect((await send([first])).status).toBe(200)
    const history = [first, assistant("READY")]
    const rejected = text("HISTORY_HEAD" + "z".repeat(320_000) + "HISTORY_TAIL")
    const result = await send([...history, rejected])
    expect(result.status).toBe(400)
    const rejectedBody = await result.json() as { error: { type: string; message: string } }
    expect(rejectedBody.error.type).toBe("invalid_request_error")
    expect(rejectedBody.error.message).toMatch(/Shorten.*file.*reference/)
    expect(rejectedBody.error.message.toLowerCase()).toStartWith("prompt is too long: antigravity user message is")
    expect(result.headers.get("x-should-retry")).toBe("false")
    expect(await steps()).toHaveLength(1)
    expect((await send([...history, rejected, text("SKIP_TOOLS normal")])).status).toBe(200)
    const frames = await steps()
    expect(frames.at(-1)?.prompt).toContain("SKIP_TOOLS normal")
    const wire = frames.slice(1).map(frame => frame.prompt).join("\n")
    expect(wire).toMatch(/HISTORY_HEAD[\s\S]*bytes omitted[\s\S]*HISTORY_TAIL/)
    expect(frames.every(frame => Buffer.byteLength(frame.prompt) <= 180_000)).toBe(true)
  })

  it("fits oversized historical and newest tool pairs during cold replay without losing their ids", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture("silent")
    const payload = "RESULT_HEAD" + "x".repeat(320_000) + "RESULT_TAIL"
    const result = await send([text("Read both chunks"), ...historicalPairs(2, payload)])
    expect(result.status).toBe(200)
    const frames = await steps()
    expect(frames.every(frame => Buffer.byteLength(frame.prompt) <= 180_000)).toBe(true)
    const replay = frames.flatMap(frame => unpack(frame.prompt))
    expectPairs(replay)
    const results = replay.flatMap(blocks).filter(block => block.type === "tool_result")
    expect(results.map(block => block.tool_use_id)).toEqual(["tool_0", "tool_1"])
    for (const result of results) expect(result.content).toMatch(/^RESULT_HEAD[\s\S]*320022 original bytes, \d+ bytes omitted[\s\S]*RESULT_TAIL$/)
  })

  it("rejects an impossible output reserve and accepts a later request with a smaller reserve", async () => {
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "3000"
    const { send, steps } = await fixture()
    const first = text("SKIP_TOOLS first")
    expect((await send([first])).status).toBe(200)
    const history = [first, assistant("READY"), text("SKIP_TOOLS continue")]
    const response = await send(history, { max_tokens: 3000 })
    expect(response.status).toBe(400)
    expect(await resultMessage(response)).toContain("reduce requested output")
    expect((await send(history)).status).toBe(200)
    expect(await steps()).toHaveLength(2)
  })

  it("applies the step budget before starting a restored CLI process", async () => {
    const { send, steps, runtime } = await fixture(undefined, true)
    const history = [text("SKIP_TOOLS completed"), assistant("READY")]
    const native = runtime.nativeSessions!
    const workspace = await mkdtemp(join(native.directory, "conversation-"))
    native.save(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages: [...history, text("Next")] }), history, {
      conversationId: "11111111-1111-4111-8111-111111111111", workspace, count: history.length,
    })
    const response = await send([...history, text("\u6f22".repeat(20000))])
    expect(response.status).toBe(400)
    expect(runtime.restored).toBe(1)
    expect(await resultMessage(response)).toContain("estimated")
    await expect(steps()).rejects.toThrow("ENOENT")
  })

  for (const [name, usages, extraCache] of [
    ["exact fit", ["USAGE_100_30000_500", "USAGE_100_40000_500"], 0],
    ["one token over", ["USAGE_100_30000_500", "USAGE_100_40001_500"], 1],
    // An indexed report from the previous turn does not keep this turn's unindexed report from applying.
    ["unindexed after an indexed turn", ["USAGE_100_1000_500", "NO_STEP_INDEX USAGE_100_40001_500"], 1],
  ] as const) it(`bases warm admission on the latest reported call (${name})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: AgMessage[] = []
    // Noncumulative, cache-heavy calls: the latest call already contains every earlier output.
    for (const usage of usages) {
      messages.push(text(`SKIP_TOOLS ${usage}`))
      const response = await send(messages)
      expect(response.status).toBe(200)
      messages.push(assistant((await response.json() as { content: { text: string }[] }).content[0]!.text))
    }
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), { continuation: true }).input_tokens
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(3)
    if (extraCache) {
      expect(runtime.reused).toBe(1)
      expect(frames[2]!.pid).not.toBe(frames[0]!.pid) // Bounded fresh replay.
    } else {
      expect(runtime.reused).toBe(2)
      expect(frames[2]!.pid).toBe(frames[0]!.pid)
    }
  })

  it("keeps a tool result charged when the requesting call's usage arrives after it", async () => {
    const { send, steps, runtime } = await fixture()
    const messages: unknown[] = [text("DELAYED_DONE")]
    const reply = async (response: Response) => {
      expect(response.status).toBe(200)
      return await response.json() as { content: { type: string; id: string }[] }
    }
    const first = await reply(await send(messages))
    const call = first.content.find(block => block.type === "tool_use")!
    // About 10,000 tokens: above the inline MCP limit, so agy receives a file pointer, but the full text is charged.
    messages.push({ role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) }] })
    const second = await reply(await send(messages))
    const batch = second.content.filter(block => block.type === "tool_use")
    expect(batch).toHaveLength(2)
    // The delayed call reported 30,105 tokens. Crediting the result to that call would leave ample room;
    // keeping its ~10,000-token charge does not fit.
    runtime.historyLimits.contextBudget = () => 30105 + 5000
    messages.push({ role: "assistant", content: second.content }, { role: "user", content: batch.map(block => ({ type: "tool_result", tool_use_id: block.id, content: "small" })) })
    const refused = await send(messages)
    expect(refused.status).toBe(400)
    expect(refused.headers.get("x-should-retry")).toBe("false")
    const refusedBody = await refused.json() as { error: { type: string; message: string } }
    expect(refusedBody.error.type).toBe("invalid_request_error")
    expect(refusedBody.error.message).toMatch(/^prompt is too long: Antigravity cannot fit this input in the remaining budget; compact the conversation$/)
    expect(refusedBody.error.message).not.toContain("Shorten the message")
    const delivered = (await steps()).filter(line => "result" in line)
    expect(delivered).toHaveLength(1) // Only the first result; neither member of the refused batch.
  })

  /** Answers each client tool call of a fixture tool loop with a ~10,000-token result; returns every status. */
  async function toolLoop(send: (messages: unknown[]) => Response | Promise<Response>, prompt: string, rounds: number) {
    const messages: unknown[] = [text(prompt)]
    const statuses: number[] = []
    for (let round = 0; round <= rounds; round++) {
      const response = await send(messages)
      statuses.push(response.status)
      if (response.status !== 200) return { statuses, error: await response.text() }
      const reply = await response.json() as { content: { type: string; id: string }[] }
      const call = reply.content.find(block => block.type === "tool_use")
      if (!call) break
      messages.push({ role: "assistant", content: reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) }] })
    }
    return { statuses, error: "" }
  }

  for (const [name, prompt] of [
    ["timely reports", "INTURN_LOOP_6"],
    ["late reports", "INTURN_LOOP_6 LATE_REPORTS"],
    ["no step indexes", "INTURN_LOOP_6 NO_STEP_INDEX"],
    // Each result is also read natively by the next call.
    ["native reads, timely reports", "INTURN_LOOP_6 NATIVE_READS"],
    ["native reads, late requester reports", "INTURN_LOOP_6 NATIVE_READS LATE_REPORTS"],
  ] as const) it(`admits a long spilled tool loop whose reported context plus the next batch fits (${name})`, async () => {
    const { send, steps, runtime } = await fixture()
    // Calls report 20,150 tokens plus 10,000 per round. Charging every batch on top of those reports
    // refuses by the fifth result; holding only the newest round leaves room for all six.
    runtime.historyLimits.contextBudget = () => 100_000
    const { statuses, error } = await toolLoop(send, prompt, 6)
    expect(error).toBe("")
    expect(statuses).toEqual(Array(7).fill(200))
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(1)
  })

  // In each fixture mode the latest applied parent report before the next batch is 30,105 tokens. Crediting the
  // first ~10,000-token result to it would fit the budget; keeping that result charged does not.
  for (const [name, prompt, splitRounds] of [
    // The call after the MCP step reads only the spill pointer, reads the file, and reports after that read.
    ["only the call that read its pointer has reported", "LATE_SPILL", 0],
    // agy reads the spilled file over two calls; the second reports no new writes.
    ["the spill is read over two calls", "CHUNKED_SPILL", 0],
    // A smaller report without step_index follows the applied indexed report.
    ["an unindexed report follows an indexed one", "MIXED_UNINDEXED", 0],
    // One call's two tool calls reach the client in separate round trips, the large result first.
    ["a later batch of the same round follows it", "SPLIT_ROUND", 1],
  ] as const) it(`keeps an in-turn result charged when ${name}`, async () => {
    const { send, runtime } = await fixture()
    const messages: unknown[] = [text(prompt)]
    let response = await send(messages)
    for (const content of ["x".repeat(40000), ...Array<string>(splitRounds).fill("small")]) {
      expect(response.status).toBe(200)
      const reply = await response.json() as { content: { type: string; id: string }[] }
      const call = reply.content.find(block => block.type === "tool_use")!
      messages.push({ role: "assistant", content: reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content }] })
      response = await send(messages)
    }
    expect(response.status).toBe(200)
    const next = (await response.json() as { content: { type: string; id: string }[] }).content
    runtime.historyLimits.contextBudget = () => 30105 + 5000
    messages.push({ role: "assistant", content: next }, { role: "user", content: [{ type: "tool_result", tool_use_id: next.find(block => block.type === "tool_use")!.id, content: "small" }] })
    const refused = await send(messages)
    expect(refused.status).toBe(400)
    expect(await refused.text()).toContain("prompt is too long: Antigravity cannot fit this input in the remaining budget; compact the conversation")
  })

  for (const extraTokens of [0, 1]) it(`ignores a late usage report from an older call (${extraTokens ? "one token over" : "exact fit"})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: AgMessage[] = [text("SKIP_TOOLS USAGE_100_40000_500 STALE_AFTER_FINAL")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    messages.push(assistant((await first.json() as { content: { text: string }[] }).content[0]!.text))
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), { continuation: true }).input_tokens
    // The newest call reported 40,600 tokens; the older call's 1,105-token report arrives after it.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 - extraTokens
    expect((await send([...messages, next])).status).toBe(200)
    expect(runtime.reused).toBe(extraTokens ? 0 : 1)
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(extraTokens ? 2 : 1)
  })

  it("refuses the next history part when a priming call reports a full context", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps, runtime } = await fixture()
    runtime.childEnv.AGY_FIXTURE_PRIMING_CACHE = "500000"
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(400)
    expect(result.headers.get("x-should-retry")).toBe("false")
    const body = await result.json() as { error: { type: string; message: string } }
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toMatch(/^prompt is too long: Antigravity cannot fit this input in the remaining budget; compact the conversation$/)
    expect(body.error.message).not.toContain("Shorten the message")
    expect(await steps()).toHaveLength(1)
  })

  for (const [name, prompt, credited, emptyTurn] of [
    ["reported", "Call lookup USAGE_100_40000_500", true],
    ["unreported", "Call lookup USAGE_100_40000_500 NO_FINAL_USAGE", false],
    // Without step indexes only the arrival order of the final call's activity keeps the result charged.
    ["only the requesting call reports, late; the final call streams no text", "LATE_DONE_THINKING NO_STEP_INDEX", false],
    // The late report arrives last, so only the step indexes keep the result charged.
    ["only the requesting call reports, after the final call's text", "LATE_DONE_AFTER_FINAL", false],
    ["reported, then an older call reports late", "Call lookup USAGE_100_40000_500 STALE_AFTER_FINAL", true],
    // A warm input that reports nothing must not release the round the previous input left held.
    ["only the requesting call reports, after the final call's text; an unreported empty turn follows", "LATE_DONE_AFTER_FINAL", false, "EMPTY_SUCCESS"],
  ] as const) it(`keeps tool results charged by a finished turn until a later call reports them (${name})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: unknown[] = [text(prompt)]
    const first = await send(messages)
    const reply = await first.json() as { stop_reason: string; content: { type: string; id: string }[] }
    expect(reply.stop_reason).toBe("tool_use")
    const call = reply.content.find(block => block.type === "tool_use")!
    messages.push({ role: "assistant", content: reply.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) }] })
    const second = await send(messages)
    expect(second.status).toBe(200)
    messages.push({ role: "assistant", content: (await second.json() as { content: unknown }).content })
    let slack = 0
    if (emptyTurn) {
      const empty = text(emptyTurn)
      const response = await send([...messages, empty])
      expect(response.status).toBe(200)
      messages.push(empty, { role: "assistant", content: (await response.json() as { content: unknown }).content })
      // Room for the empty turn's own input, far below the ~10,000-token result.
      slack = 2000
    }
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), { continuation: true }).input_tokens
    // Calls report 40,600 tokens. Only a call after the ~10,000-token result has read it; otherwise it stays charged.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 + slack
    expect((await send([...messages, next])).status).toBe(200)
    expect(runtime.reused).toBe(credited ? 1 : emptyTurn ? 1 : 0)
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(credited ? 1 : 2)
  })

  it("estimates warm reuse with the native tools the continuation renders", async () => {
    const { send, steps, runtime } = await fixture(undefined, false, true, true)
    const messages: AgMessage[] = [text("SKIP_TOOLS USAGE_100_40000_500")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    messages.push(assistant((await first.json() as { content: { text: string }[] }).content[0]!.text))
    const next = text("SKIP_TOOLS NEXT")
    const request = parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] })
    const rendered = estimateAgTokens(request, { continuation: true }, agNativeTools(runtime.options)).input_tokens
    expect(rendered).toBeGreaterThan(estimateAgTokens(request, { continuation: true }).input_tokens)
    // One token short for the continuation as rendered with native tools.
    runtime.historyLimits.contextBudget = () => 40600 + rendered + 32 + 128 - 1
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(runtime.reused).toBe(0)
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).not.toBe(frames[0]!.pid) // Bounded fresh replay.
  })

  for (const cidFlag of ["INIT_CID ", ""]) it(`does not let a smaller tool, subagent, or child-conversation usage overwrite the parent context admission baseline (${cidFlag ? "established parent id" : "unknown parent id"})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: AgMessage[] = [text(`SKIP_TOOLS ${cidFlag}USAGE_100_40000_500 SUBAGENT_SMALL_USAGE`)]
    const first = await send(messages)
    expect(first.status).toBe(200)
    messages.push(assistant((await first.json() as { content: { text: string }[] }).content[0]!.text))
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), { continuation: true }).input_tokens
    // Parent baseline is 40,600 tokens; smaller tool/subagent/child usage must not relax admission below it.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 - 1
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(runtime.reused).toBe(0)
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).not.toBe(frames[0]!.pid)
  })

  for (const cidFlag of ["INIT_CID ", ""]) it(`keeps terminal write credit and local output baseline untouched by foreign-conversation frames (${cidFlag ? "established parent id" : "unknown parent id"})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: unknown[] = [text(`Call lookup ${cidFlag}USAGE_100_40000_500`)]
    const first = await send(messages)
    const reply = await first.json() as { stop_reason: string; content: { type: string; id: string }[] }
    expect(reply.stop_reason).toBe("tool_use")
    const call = reply.content.find(block => block.type === "tool_use")!
    messages.push(
      { role: "assistant", content: reply.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "x".repeat(40000) + " FOREIGN_CHILD_AFTER_PARENT" }] },
    )
    const second = await send(messages)
    expect(second.status).toBe(200)
    messages.push({ role: "assistant", content: (await second.json() as { content: unknown }).content })
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), { continuation: true }).input_tokens
    // Foreign child reports 50,000 output tokens after parent report: must neither block terminal credit nor inflate local outputTokens.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128
    expect((await send([...messages, next])).status).toBe(200)
    expect(runtime.reused).toBe(1)
    expect(new Set((await steps()).map(frame => frame.pid)).size).toBe(1)
  })

  it("accepts a restored session's matching conversation_id without init while rejecting foreign or empty IDs", async () => {
    const { send, steps, runtime } = await fixture(undefined, true)
    const history = [text("SKIP_TOOLS completed"), assistant("READY")]
    const native = runtime.nativeSessions!
    const workspace = await mkdtemp(join(native.directory, "conversation-"))
    native.save(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages: [...history, text("Next")] }), history, {
      conversationId: "11111111-1111-4111-8111-111111111111", workspace, count: history.length,
    })
    const restoredTurn = text("SKIP_TOOLS MATCH_ARG_CID USAGE_100_40000_500 SUBAGENT_SMALL_USAGE")
    const first = await send([...history, restoredTurn])
    expect(first.status).toBe(200)
    expect(runtime.restored).toBe(1)
    const body = await first.json() as { content: { text: string }[]; usage: Record<string, number> }
    expect(body.usage).toEqual({ input_tokens: 100, output_tokens: 500, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0 })
    const messages = [...history, restoredTurn, assistant(body.content[0]!.text)]
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), { continuation: true }).input_tokens
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128 - 1
    expect((await send([...messages, next])).status).toBe(200)
    const frames = await steps()
    expect(runtime.reused).toBe(0)
    expect(frames).toHaveLength(2)
    expect(frames[1]!.pid).not.toBe(frames[0]!.pid)
  })

  it("weights 2-byte UTF-8 scripts at 0.75 tokens/char while preserving ASCII and 3+/4-byte bounds", () => {
    // Boundary code points: U+007F (1B -> 0.25), U+0080/U+07FF (2B -> 0.75), U+0800 (3B -> 3.0).
    expect(agTextTokenWeight("\u007f")).toBe(0.25)
    expect(agTextTokenWeight("\u0080")).toBe(0.75)
    expect(agTextTokenWeight("\u07ff")).toBe(0.75)
    expect(agTextTokenWeight("\u0800")).toBe(3)
    expect(agTextTokenWeight("abcd")).toBe(1)

    // 2-byte alphabetic scripts drop from 2.0 tokens/char to 0.75 tokens/char.
    for (const sample of ["Кириллица", "Ελληνικά", "العربية", "עברית", "éŁßğ"]) {
      expect(agTextTokenWeight(sample)).toBe(sample.length * 0.75)
    }

    // 3-byte (CJK, Vietnamese Latin Extended Additional) and 4-byte (emoji) keep 1 token per UTF-8 byte.
    expect(agTextTokenWeight("\u6f22\u4e2d")).toBe(6)
    expect(agTextTokenWeight("\u1ec7")).toBe(3)
    expect(agTextTokenWeight("\u{1F600}")).toBe(4)

    // Mixed ASCII + Cyrillic + CJK + emoji sums each class accurately.
    expect(agTextTokenWeight("abЯ\u6f22\u{1F600}")).toBe(0.5 + 0.75 + 3 + 4)

    const count = estimateAgTokens(parseAgRequest({ model: "fixture-model", messages: [{ role: "user", content: "Привет мир" }] }))
    expect(count.estimation.method).toBe("ascii/4-plus-2byte*0.75-plus-3plus-utf8-bytes")
  })

  it("plans long Russian chats within the default step cap and model context budget", () => {
    const ruSentence = "Разработка распределённых систем требует внимательного отношения к согласованности данных, обработке сетевых задержек и отказоустойчивости сервисов. "
    const ru15k = ruSentence.repeat(Math.ceil(15_000 / ruSentence.length))
    const ru30k = ruSentence.repeat(Math.ceil(30_000 / ruSentence.length))

    // ~510k chars / ~960 KB UTF-8 (~200k real Claude tokens): previously ~19 steps and ~922k estimated tokens.
    const claude200k = parseAgRequest({
      model: "claude-sonnet-5-5-low",
      max_tokens: 8192,
      messages: [
        ...Array.from({ length: 16 }, (_, i): AgMessage[] => [
          text(`Вопрос ${i}: ${ru15k}`),
          assistant(`Ответ ${i}: ${ru15k}`),
        ]).flat(),
        text(ru30k),
      ],
    })
    const claudeSteps = planAgSplit(claude200k, [], "", 180_000, 12, 52_000)
    expect(claudeSteps.length).toBeLessThanOrEqual(12)
    const claudeEst = claudeSteps.reduce((sum, step) => sum + estimateAgTextTokens(step) + 32, 0)
    expect(claudeEst).toBeLessThan(480_000)

    // ~750k chars / ~1.42 MB UTF-8 (previously 51 steps and 1,366,265 estimated tokens on origin/main).
    const geminiLong = parseAgRequest({
      model: "gemini-4-neon-low",
      max_tokens: 8192,
      messages: [
        ...Array.from({ length: 24 }, (_, i): AgMessage[] => [
          text(`Вопрос ${i}: ${ru15k}`),
          assistant(`Ответ ${i}: ${ru15k}`),
        ]).flat(),
        text(ru30k),
      ],
    })
    const geminiSteps = planAgSplit(geminiLong, [], "", 180_000, 64, 52_000)
    expect(geminiSteps.length).toBeLessThanOrEqual(16)
    const geminiEst = geminiSteps.reduce((sum, step) => sum + estimateAgTextTokens(step) + 32, 0)
    expect(geminiEst).toBeLessThan(1_000_000)

    // ~690k chars / ~1.31 MB UTF-8 fits within the default 12-step limit.
    const fitsDefaultCap = parseAgRequest({
      model: "gemini-4-neon-low",
      max_tokens: 8192,
      messages: [
        ...Array.from({ length: 22 }, (_, i): AgMessage[] => [
          text(`Вопрос ${i}: ${ru15k}`),
          assistant(`Ответ ${i}: ${ru15k}`),
        ]).flat(),
        text(ru30k),
      ],
    })
    expect(planAgSplit(fitsDefaultCap, [], "", 180_000, 12, 52_000).length).toBeLessThanOrEqual(12)
  })

  it("disables multi-step splitting when MERIDIAN_AGY_CHUNKED_HISTORY=0 across fresh, warm-overflow, and restored paths", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"

    // 1. Fresh oversized newest message returns 400 without spawning agy.
    const fresh = await fixture()
    const oversized = await fresh.send([text("SKIP_TOOLS FRESH_HEAD\n" + "x".repeat(400_000) + "\nFRESH_TAIL")])
    expect(oversized.status).toBe(400)
    const oversizedBody = await oversized.json() as { error: { message: string } }
    expect(oversizedBody.error.message).toStartWith("prompt is too long: Antigravity user message is")
    await expect(fresh.steps()).rejects.toThrow("ENOENT")

    // 2. Oversized Russian newest message with trailing steering returns 400 instead of splitting.
    const steering = await fixture()
    const ruLong = "Разработка распределённых систем требует внимательного отношения к согласованности данных. ".repeat(1_000)
    const steered = await steering.send([text(ruLong), { role: "system", content: "Отвечай кратко" }])
    expect(steered.status).toBe(400)
    const steeredBody = await steered.json() as { error: { message: string } }
    expect(steeredBody.error.message).toStartWith("prompt is too long: Antigravity cannot fit the newest complete turn in its input budget")
    await expect(steering.steps()).rejects.toThrow("ENOENT")

    // 3. Long Russian history with a short newest turn uses one trimmed cold step (no History loading steps).
    const ruSentence = "Разработка распределённых систем требует внимательного отношения к согласованности данных. "
    const ruTurn = ruSentence.repeat(300)
    const cold = await fixture()
    const trimmed = await cold.send([
      ...Array.from({ length: 12 }, (_, i): AgMessage[] => [text(`Вопрос ${i}: ${ruTurn}`), assistant(`Ответ ${i}: ${ruTurn}`)]).flat(),
      text("SKIP_TOOLS КОРОТКИЙ_ВОПРОС"),
    ])
    expect(trimmed.status).toBe(200)
    const coldFrames = await cold.steps()
    expect(coldFrames).toHaveLength(1)
    expect(coldFrames[0]!.prompt).not.toStartWith("History loading step.")
    expect(coldFrames[0]!.prompt).toContain("КОРОТКИЙ_ВОПРОС")

    // 4. An oversized warm input returns 400 before it touches the warm process.
    const warm = await fixture()
    expect((await warm.send([text("SKIP_TOOLS first")])).status).toBe(200)
    const warmOverflow = await warm.send([text("SKIP_TOOLS first"), assistant("READY"), text("SKIP_TOOLS " + "x".repeat(220_000))])
    expect(warmOverflow.status).toBe(400)
    expect(await warmOverflow.text()).toContain("prompt is too long: Antigravity user message is")
    expect(warm.runtime.reclaimed).toBe(0)
    expect(await warm.steps()).toHaveLength(1)

    // 5. Restored CLI delta overflow returns 400 instead of splitting.
    const restored = await fixture(undefined, true)
    const history = [text("SKIP_TOOLS completed"), assistant("READY")]
    const native = restored.runtime.nativeSessions!
    const workspace = await mkdtemp(join(native.directory, "conversation-"))
    native.save(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages: [...history, text("Next")] }), history, {
      conversationId: "22222222-2222-4222-8222-222222222222", workspace, count: history.length,
    })
    const restoredOverflow = await restored.send([...history, text("SKIP_TOOLS RESTORED_HEAD " + "\u6f22".repeat(20_000))])
    expect(restoredOverflow.status).toBe(400)
    expect(await restoredOverflow.text()).toContain("Antigravity input step exceeds its estimated budget of 52000 tokens")
    await expect(restored.steps()).rejects.toThrow("ENOENT")
  })
})

async function resultMessage(response: Response): Promise<string> {
  return (await response.json() as { error: { message: string } }).error.message
}
