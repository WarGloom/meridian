import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AntigravityRuntime } from "../proxy/backends/antigravityRuntime"
import { createAntigravityServer } from "../proxy/backends/antigravity"
import { blocks, parseAgRequest, renderAgPrompt, type AgMessage } from "../proxy/backends/antigravityProtocol"
import { estimateAgTextTokens, estimateAgTokens } from "../proxy/backends/antigravityTokens"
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
    expect(plain?.prompt).toBe(renderAgPrompt(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages }), [], { inlineToolSchemas: false }))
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
    expect(rejectedBody.error.message.toLowerCase()).not.toContain("prompt is too long")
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

  for (const extraCache of [0, 1]) it(`bases warm admission on the latest reported call (${extraCache ? "one token over" : "exact fit"})`, async () => {
    const { send, steps, runtime } = await fixture()
    const messages: AgMessage[] = []
    // Noncumulative, cache-heavy calls: the latest call already contains every earlier output.
    for (const usage of ["USAGE_100_30000_500", `USAGE_100_${40000 + extraCache}_500`]) {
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

  for (const [name, prompt, credited] of [
    ["reported", "Call lookup USAGE_100_40000_500", true],
    ["unreported", "Call lookup USAGE_100_40000_500 NO_FINAL_USAGE", false],
    ["only the requesting call reports, late", "LATE_DONE_NO_FINAL", false],
    ["only the requesting call reports, late; the final call streams no text", "LATE_DONE_THINKING", false],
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
    const next = text("SKIP_TOOLS NEXT")
    const delta = estimateAgTokens(parseAgRequest({ model: "fixture-model", max_tokens: 128, tools, messages: [next] }), { continuation: true }).input_tokens
    // Calls report 40,600 tokens. Only a call after the ~10,000-token result has read it; otherwise it stays charged.
    runtime.historyLimits.contextBudget = () => 40600 + delta + 32 + 128
    expect((await send([...messages, next])).status).toBe(200)
    expect(runtime.reused).toBe(credited ? 1 : 0)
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
})

async function resultMessage(response: Response): Promise<string> {
  return (await response.json() as { error: { message: string } }).error.message
}
