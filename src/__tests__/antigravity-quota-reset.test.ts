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
})
