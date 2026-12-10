import { describe, expect, it } from "bun:test"
import { AgPoolFailure, classifyAgFailure } from "../proxy/backends/antigravityProtocol"

const quota = (reset: string) => `rate_limit_error: Individual quota reached. Please upgrade your subscription to increase your limits. ${reset}`

describe("classifyAgFailure retry hint", () => {
  it("reports the reset the CLI names for an exhausted quota", () => {
    expect(classifyAgFailure(quota("Resets in 3h36m50s.")).retryAfter).toBe(3 * 3600 + 36 * 60 + 50)
    expect(classifyAgFailure(quota("Resets in 2h42m27s.")).retryAfter).toBe(2 * 3600 + 42 * 60 + 27)
    expect(classifyAgFailure(quota("Resets in 3h59m4s."), true)).toBeInstanceOf(AgPoolFailure)
    expect(classifyAgFailure(quota("Resets in 3h59m4s."), true).retryAfter).toBe(3 * 3600 + 59 * 60 + 4)
  })

  it("keeps the default without a reset and the explicit retry form unchanged", () => {
    expect(classifyAgFailure(quota("")).retryAfter).toBe(60)
    expect(classifyAgFailure("429 Too Many Requests: retry after 30 seconds").retryAfter).toBe(30)
  })

  it("classifies upstream context-window overflow as non-retryable 400 with canonical prompt-is-too-long prefix", () => {
    for (const message of [
      "The input token count (520000) exceeds the maximum number of tokens allowed (512000)",
      "INVALID_ARGUMENT: context_length_exceeded",
      "Prompt is too long",
    ]) {
      const error = classifyAgFailure(message)
      expect(error.status).toBe(400)
      expect(error.type).toBe("invalid_request_error")
      expect(error.shouldRetry).toBe(false)
      expect(error.message).toMatch(/^prompt is too long/i)
    }

    const rateLimited = classifyAgFailure("429 rate limit: token limit exceeded, retry after 15 seconds")
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.type).toBe("rate_limit_error")
    expect(rateLimited.retryAfter).toBe(15)
  })
})
