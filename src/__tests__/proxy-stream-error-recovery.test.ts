/**
 * Stream Error Recovery Tests
 *
 * When an error occurs mid-stream (after message_start has been emitted), the
 * proxy must close the message lifecycle so clients don't crash accessing
 * usage.input_tokens on an incomplete response (#168) — AND the error must
 * reach them.
 *
 * Order changed deliberately: the error event now precedes message_stop. #168
 * put it after, which satisfied the lifecycle but hid the failure — clients stop
 * reading the body at message_stop, so the error was written into a stream
 * nobody was consuming. A failed turn then looked exactly like a successful
 * empty one, and an autonomous loop treated it as a completed turn. The
 * lifecycle guarantee is unchanged; only the frame that carries the bad news
 * moved ahead of the marker that ends the read.
 *
 * The failed turn also stops claiming stop_reason "end_turn" when it produced no
 * text: a cut-off turn is truncated, and "max_tokens" is the wire's word for
 * that.
 *
 * See: https://github.com/rynfar/meridian/issues/168
 */

import { describe, it, expect, mock, beforeEach } from "bun:test"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import {
  messageStart,
  textBlockStart,
  textDelta,
  blockStop,
  parseSSE,
  withMockSdkSessionId,
  toolUseBlockStart,
  inputJsonDelta,
} from "./helpers"
import { UpstreamIdleError } from "../proxy/streamIdleGuard"

let mockMessages: any[] = []
let mockErrorAfter: number | null = null
const RATE_LIMIT_ERROR = "429 Too Many Requests - rate limit exceeded"
let mockErrorMessage = RATE_LIMIT_ERROR
let mockStreamError: Error | null = null
let mockQueryCount = 0
let mockLogObserver: ((event: string, fields?: Record<string, unknown>) => void) | undefined

installSdkMock(() => ({
  query: (params: any) => {
    mockQueryCount++
    return (async function* () {
      let yielded = 0
      for (const msg of mockMessages) {
        yield withMockSdkSessionId(msg, params.options)
        yielded++
        if (mockErrorAfter !== null && yielded >= mockErrorAfter) {
          throw mockStreamError ?? new Error(mockErrorMessage)
        }
      }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "proxy-stream-error-recovery.test.ts")

installLoggerMock(() => ({
  claudeLog: (event: string, fields?: Record<string, unknown>) => { mockLogObserver?.(event, fields) },
  withClaudeLogContext: (_ctx: any, fn: any) => fn(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")

function createTestApp() {
  const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
  return app
}

async function postStream(app: any, content = "hello", tools?: Array<Record<string, unknown>>) {
  const req = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content }],
      ...(tools ? { tools } : {}),
    }),
  })
  const response = await app.fetch(req)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let result = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    result += decoder.decode(value, { stream: true })
  }
  return parseSSE(result)
}

describe("Stream error recovery after message_start", () => {
  beforeEach(async () => {
    mockMessages = []
    mockErrorAfter = null
    mockErrorMessage = RATE_LIMIT_ERROR
    mockStreamError = null
    mockQueryCount = 0
    mockLogObserver = undefined
    await clearSessionCache()
  })

  describe("safeguard refusals (#1511)", () => {
    const stopDetails = { type: "refusal", category: "cyber", explanation: "Blocked under the Usage Policy." }
    const refusalRow = (parentToolUseId: string | null = null) => ({
      type: "assistant",
      parent_tool_use_id: parentToolUseId,
      error: "invalid_request",
      uuid: "11111111-1111-4111-8111-111111111111",
      session_id: "sdk-session",
      message: {
        id: "msg_refused",
        type: "message",
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: "API Error: safeguards flagged this message" }],
        stop_reason: "refusal",
        stop_details: stopDetails,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
    const refusalError = "Claude Code returned an error result: API Error: Opus 5.5's safeguards flagged this message."

    const finalDelta = (events: Awaited<ReturnType<typeof postStream>>) =>
      events.filter((e) => e.event === "message_delta").at(-1)?.data as any

    it("closes a refused turn as a refusal so clients do not continue it", async () => {
      mockMessages = [messageStart("msg_refused"), refusalRow()]
      mockErrorAfter = 2
      mockErrorMessage = refusalError

      const events = await postStream(createTestApp())
      const eventTypes = events.map((e) => e.event)

      expect(finalDelta(events).delta).toEqual({
        stop_reason: "refusal",
        stop_sequence: null,
        stop_details: stopDetails,
      })
      expect(eventTypes.indexOf("error")).toBeGreaterThan(eventTypes.lastIndexOf("message_delta"))
      expect(eventTypes.indexOf("error")).toBeLessThan(eventTypes.lastIndexOf("message_stop"))
    })

    it("does not attribute a subagent's refusal to the client's turn", async () => {
      mockMessages = [messageStart("msg_parent"), refusalRow("toolu_subagent")]
      mockErrorAfter = 2
      mockErrorMessage = refusalError

      const delta = finalDelta(await postStream(createTestApp())).delta
      expect(delta.stop_reason).toBe("max_tokens")
      expect(delta).not.toHaveProperty("stop_details")
    })

    // The request ID holds "429", which the text rules read as a rate limit.
    it.each([true, false])("reports a refusal once, as a final error with Anthropic's reason (stream: %p)", async (stream) => {
      mockMessages = [...(stream ? [messageStart("msg_refused")] : []), refusalRow()]
      mockErrorAfter = mockMessages.length
      mockErrorMessage = `${refusalError}\n\nRequest ID: req_429`
      const expected = { type: "invalid_request_error", message: mockErrorMessage }

      if (stream) {
        const events = await postStream(createTestApp())
        expect((events.find((e) => e.event === "error")?.data as any).error).toEqual(expected)
      } else {
        const response = await createTestApp().fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1024, stream: false, messages: [{ role: "user", content: "hello" }] }),
        }))
        expect(response.status).toBe(400)
        expect(((await response.json()) as any).error).toEqual(expected)
      }
      expect(mockQueryCount).toBe(1)
    })
  })

  it("closes the message lifecycle and puts the error where the client will read it", async () => {
    mockMessages = [
      messageStart("msg_1"),
      textBlockStart(0),
      textDelta(0, "Starting to respond..."),
      blockStop(0),
    ]
    // Error after all 4 events (after blockStop)
    mockErrorAfter = 4

    const app = createTestApp()
    const events = await postStream(app)

    const eventTypes = events.map((e) => e.event)

    // Should have message_start
    expect(eventTypes).toContain("message_start")

    // Should have message_delta before error (the recovery delta)
    const messageDeltaIdx = eventTypes.lastIndexOf("message_delta")
    const errorIdx = eventTypes.indexOf("error")
    expect(messageDeltaIdx).toBeGreaterThan(-1)
    expect(errorIdx).toBeGreaterThan(-1)
    expect(messageDeltaIdx).toBeLessThan(errorIdx)

    // message_stop comes AFTER the error: it is the marker at which clients
    // stop reading, so anything queued behind it is never seen.
    const messageStopIdx = eventTypes.lastIndexOf("message_stop")
    expect(messageStopIdx).toBeGreaterThan(-1)
    expect(messageStopIdx).toBeGreaterThan(errorIdx)

    // The recovery message_delta should have usage with output_tokens
    const recoveryDelta = events[messageDeltaIdx]
    expect((recoveryDelta?.data as any).usage).toBeDefined()
    expect((recoveryDelta?.data as any).usage.output_tokens).toBe(0)

    // The error should still be present
    const errorEvent = events[errorIdx]
    expect((errorEvent?.data as any).error.type).toBe("rate_limit_error")

    // #770: a turn that streamed text and THEN failed used to close with
    // "end_turn" — the wire's word for a clean finish. The client commits a
    // successful message and never retries. Partial output followed by a crash
    // is a truncation, and nothing here can know the answer was complete.
    expect((recoveryDelta?.data as any).delta.stop_reason).toBe("max_tokens")
  })

  it("reports a signal-stopped SDK as a transient SSE error after text", async () => {
    mockMessages = [messageStart("msg_signal"), textBlockStart(0), textDelta(0, "partial")]
    mockErrorAfter = 3
    mockErrorMessage = "Claude Code process exited with code 143"

    const events = await postStream(createTestApp())
    const errorIndex = events.findIndex(event => event.event === "error")
    const error = events[errorIndex]?.data as { error: { type: string; message: string } }
    expect(error.error.type).toBe("api_error")
    expect(error.error.message).toBe("Service temporarily unavailable: the Claude Code process serving this request was stopped by a signal (exit code 143), as happens when Meridian restarts or the process is killed for memory. Retry the request.")
    expect(events.findIndex(event => event.event === "content_block_delta")).toBeLessThan(errorIndex)
    expect(events.findIndex(event => event.event === "message_stop")).toBeGreaterThan(errorIndex)
  })

  it("closes a dangling content block before the terminal error envelope", async () => {
    mockMessages = [
      messageStart("msg_dangling"),
      textBlockStart(4),
      textDelta(4, "partial"),
    ]
    mockErrorAfter = 3

    const app = createTestApp()
    const events = await postStream(app)
    const eventTypes = events.map((event) => event.event)
    const blockStopIndex = eventTypes.indexOf("content_block_stop")
    const messageDeltaIndex = eventTypes.indexOf("message_delta")
    const errorIndex = eventTypes.indexOf("error")
    const messageStopIndex = eventTypes.indexOf("message_stop")

    expect(blockStopIndex).toBeGreaterThan(-1)
    expect(messageDeltaIndex).toBeGreaterThan(blockStopIndex)
    expect(errorIndex).toBeGreaterThan(messageDeltaIndex)
    expect(messageStopIndex).toBeGreaterThan(errorIndex)
    expect(events.slice(messageDeltaIndex + 1).some((event) =>
      event.event.startsWith("content_block_"))).toBe(false)
  })

  it("should emit error immediately when message_start was NOT sent", async () => {
    // Error before any events are yielded
    mockMessages = []
    mockErrorAfter = 0

    // Need at least one message to trigger the generator
    mockMessages = [messageStart("msg_1")]
    mockErrorAfter = 0

    const app = createTestApp()

    // When error happens before message_start, it goes to the outer catch
    // which returns a JSON error response (not SSE)
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 1024,
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    })
    const response = await app.fetch(req)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let result = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      result += decoder.decode(value, { stream: true })
    }
    const events = parseSSE(result)

    // Should NOT have message_delta or message_stop (no recovery needed)
    const eventTypes = events.map((e) => e.event)
    if (eventTypes.includes("error")) {
      // If we got SSE events, message_start should not be present
      // and there should be no recovery delta/stop
      const hasMessageStart = eventTypes.includes("message_start")
      if (!hasMessageStart) {
        expect(eventTypes.filter((t) => t === "message_delta").length).toBe(0)
        expect(eventTypes.filter((t) => t === "message_stop").length).toBe(0)
      }
    }
  })

  it("should error after message_start but before any content", async () => {
    mockMessages = [messageStart("msg_1")]
    // Error right after message_start
    mockErrorAfter = 1

    const app = createTestApp()
    const events = await postStream(app)

    const eventTypes = events.map((e) => e.event)

    expect(eventTypes).toContain("message_start")
    expect(eventTypes).toContain("message_delta")
    expect(eventTypes).toContain("message_stop")
    expect(eventTypes).toContain("error")

    // The lifecycle closes, but the error is reachable: delta, error, stop.
    const messageDeltaIdx = eventTypes.lastIndexOf("message_delta")
    const messageStopIdx = eventTypes.lastIndexOf("message_stop")
    const errorIdx = eventTypes.indexOf("error")
    expect(messageDeltaIdx).toBeLessThan(errorIdx)
    expect(messageStopIdx).toBeGreaterThan(errorIdx)

    // A turn that died before producing text must not claim it finished: that
    // is the shape an autonomous loop reads as a completed, empty turn.
    const delta = events[messageDeltaIdx]?.data as any
    expect(delta.delta.stop_reason).toBe("max_tokens")
  })

  it("should close upstream idle errors after message_stop without a client error event", async () => {
    mockMessages = [messageStart("msg_1")]
    mockErrorAfter = 1
    mockStreamError = new UpstreamIdleError(90_000, 90_001)

    const app = createTestApp()
    const events = await postStream(app)

    const eventTypes = events.map((e) => e.event)
    expect(eventTypes).toContain("message_start")
    expect(eventTypes).toContain("message_delta")
    expect(eventTypes).toContain("message_stop")
    expect(eventTypes).not.toContain("error")
    expect(JSON.stringify(events)).not.toContain("upstream_timeout")
  })

  it.each([
    ["empty input", []],
    ["partial json", [inputJsonDelta(1, '{"file_pa')]],
  ] as const)("leaves an open client tool_use block unclosed and ends with the error frame (%s)", async (_label, deltas) => {
    const savedPassthrough = process.env.MERIDIAN_PASSTHROUGH
    process.env.MERIDIAN_PASSTHROUGH = "1"
    const logs: Array<{ event: string; fields?: Record<string, unknown> }> = []
    mockLogObserver = (event, fields) => logs.push({ event, fields })
    try {
      mockMessages = [
        messageStart("msg_open_tool"),
        textBlockStart(0),
        textDelta(0, "Checking"),
        blockStop(0),
        toolUseBlockStart(1, "read", "tu-open"),
        ...deltas,
      ]
      mockErrorAfter = mockMessages.length
      const events = await postStream(createTestApp(), "read a file", [
        { name: "read", description: "read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
      ])
      expect(events.some(e => e.event === "content_block_start" && JSON.stringify(e.data).includes('"id":"tu-open"'))).toBe(true)
      expect(events.filter(e => e.event === "content_block_stop").map(e => e.data.index)).toEqual([0])
      expect(events.filter(e => e.event === "message_delta" || e.event === "message_stop")).toEqual([])
      expect(events.at(-1)).toMatchObject({ event: "error", data: { type: "error", error: { type: "rate_limit_error" } } })
      expect(logs.filter(l => l.event === "stream.open_tool_blocks_aborted")).toEqual([
        { event: "stream.open_tool_blocks_aborted", fields: { source: "error", count: 1 } },
      ])
      expect(logs.some(l => l.event === "envelope.violation" || l.event === "stream.dangling_blocks_closed")).toBe(false)
    } finally {
      if (savedPassthrough === undefined) delete process.env.MERIDIAN_PASSTHROUGH
      else process.env.MERIDIAN_PASSTHROUGH = savedPassthrough
    }
  })

  it("drops buffered tool arguments instead of flushing or closing an open repairable tool_use on stream error", async () => {
    const savedPassthrough = process.env.MERIDIAN_PASSTHROUGH
    process.env.MERIDIAN_PASSTHROUGH = "1"
    try {
      mockMessages = [
        messageStart("msg_buffered_tool"),
        toolUseBlockStart(0, "mcp__oc__measure", "tu-buffered"),
        inputJsonDelta(0, '{"timeout":"60"}'),
      ]
      mockErrorAfter = 3
      const events = await postStream(createTestApp(), "measure", [
        { name: "measure", description: "measure", input_schema: { type: "object", properties: { timeout: { type: "number" } }, required: ["timeout"] } },
      ])
      expect(events.some(e => e.event === "content_block_start" && JSON.stringify(e.data).includes('"id":"tu-buffered"'))).toBe(true)
      expect(events.filter(e => e.event === "content_block_delta")).toEqual([])
      expect(events.filter(e => e.event === "content_block_stop")).toEqual([])
      expect(events.filter(e => e.event === "message_delta" || e.event === "message_stop")).toEqual([])
      expect(events.at(-1)).toMatchObject({ event: "error", data: { type: "error", error: { type: "rate_limit_error" } } })
    } finally {
      if (savedPassthrough === undefined) delete process.env.MERIDIAN_PASSTHROUGH
      else process.env.MERIDIAN_PASSTHROUGH = savedPassthrough
    }
  })

  it("emits timeout_error instead of message_stop when UpstreamIdleError hits an open tool_use block", async () => {
    const savedPassthrough = process.env.MERIDIAN_PASSTHROUGH
    process.env.MERIDIAN_PASSTHROUGH = "1"
    const logs: Array<{ event: string; fields?: Record<string, unknown> }> = []
    mockLogObserver = (event, fields) => logs.push({ event, fields })
    try {
      mockMessages = [
        messageStart("msg_idle_open_tool"),
        toolUseBlockStart(0, "read", "tu-idle"),
      ]
      mockErrorAfter = 2
      mockStreamError = new UpstreamIdleError(90_000, 90_001)
      const events = await postStream(createTestApp(), "read stalled", [
        { name: "read", description: "read", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
      ])
      expect(events.some(e => e.event === "content_block_start" && JSON.stringify(e.data).includes('"id":"tu-idle"'))).toBe(true)
      expect(events.filter(e => e.event === "content_block_stop")).toEqual([])
      expect(events.filter(e => e.event === "message_delta" || e.event === "message_stop")).toEqual([])
      expect(events.at(-1)).toMatchObject({ event: "error", data: { type: "error", error: { type: "timeout_error" } } })
      expect(logs.filter(l => l.event === "stream.open_tool_blocks_aborted")).toEqual([
        { event: "stream.open_tool_blocks_aborted", fields: { source: "error", count: 1 } },
      ])
      expect(logs.some(l => l.event === "envelope.violation")).toBe(false)
    } finally {
      if (savedPassthrough === undefined) delete process.env.MERIDIAN_PASSTHROUGH
      else process.env.MERIDIAN_PASSTHROUGH = savedPassthrough
    }
  })
})
