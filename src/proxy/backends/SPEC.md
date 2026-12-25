---
id: antigravity-backend
type: module-design
status: active
title: Antigravity backend
parent: architecture
references: [api-contract]
depends-on: [telemetry-ui]
---

## Responsibility

Serve Anthropic Messages, OpenAI Chat Completions and a documented OpenAI
Responses subset through Google's official, signed-in `agy` CLI (preview):
subprocess lifecycle, the loopback MCP tool bridge for client-owned tools,
warm-process reuse and history replay, attachments/media adaptation, bounded
saved-answer and tool-ID recovery, optional private SQLite state, read-only
account/quota probes, provider status, and explicit Pi/OpenCode client setup.

Selected by `backend: "antigravity"` (standalone) or `"combined"` (mounted at
`/antigravity/*` beside Claude, with independent admission, processes, quotas
and shutdown).

Code: `src/proxy/backends/antigravity*.ts`, `providerStatus.ts`, and
`src/proxy/antigravitySetup.ts`. (`backends/chatgpt*.ts` in the same directory
belong to [`chatgpt-backend`](../chatgpt/SPEC.md).)

## Boundary

- Chosen at the public server entrypoint **before** Claude authentication,
  sessions, plugins or background maintenance start; the client-facing
  `AgentAdapter` is not reused as a backend selector.
- **Never imports Claude `session/` or cache modules**; Claude session-cache
  ownership is untouched in combined mode. Account identities and quota
  percentages are never mixed with Claude's.
- Does not import Hono; it adapts standard `Request`/`Response`, and only
  `server.ts` binds the listener. It may use the pure OpenAI translators, `auth`,
  `buildRuntime`, `headerSettings` and shared `telemetry-ui` presentation.
- Generation runs only through the official CLI — no Google API key or model-SDK
  fallback, and private CLI transcripts are never read.
- Client tools execute with the **client's** permissions via
  `MERIDIAN_AGY_ALLOW_TOOL_BRIDGE`; native browser/subagent capabilities need a
  separate explicit operator grant.
- The native attachment viewer accepts only exact paths staged by Meridian.
  The hook checks `read_file` against `Path` and `view_file` against
  `AbsolutePath`. Both viewers are disabled during history priming.
- Client tool results that exceed the inline MCP budget use exact files in the
  active run's private workspace. Text stays text and structured blocks stay a
  JSON array. Meridian publishes the allow-list before returning a file pointer.
  Concurrent file publications are serialized per run and identical results
  share one staged file. The existing attachment byte cap includes spilled
  client result and followup files. A result that a pending live call accepts
  reaches agy only as that call's MCP reply, within the inline limit or as a
  file pointer; a `meridian_parallel` batch returns one combined reply under
  the same rule. So agy's input-step limit does not apply to a live
  tool-result batch within the HTTP request size limit, the estimated context
  budget, and the 32 MiB conversation attachment cap. Meridian stages any
  spilled result and followup files (including a `meridian_parallel` aggregate
  file) before resolving any pending call, so context-budget or attachment-cap
  refusals fail atomically before any call is marked consumed or delivered.
  Replayed history (a lost owner, a retry, a retired warm process) still renders
  results into stdin under the step guards in *Input and context budgets*.
- Client setup writes where the client itself reads: Pi's directory is resolved
  by the shared `piAgentDirectory()` (`PI_CODING_AGENT_DIR` with Pi's own `~`
  expansion), the same as `meridian setup --client pi`.
- Persistence (`statePath`) is opt-in and bounded; Antigravity plugins
  (`antigravityPlugins.ts`) are separate from Claude user plugins.

The full runtime, replay, recovery and persistence contract is in
[`architecture`](../../../ARCHITECTURE.md) → *Antigravity runtime and combined
provider service*; public routes and headers are in
[`api-contract`](../../../.agents/references/api-contract.md); feature status in
`docs/antigravity-support.md`.

## Durable state journal

Private libsql state prefers a rollback journal (`journal_mode = DELETE`) to avoid the bundled SQLite engine's [WAL-reset bug](https://sqlite.org/wal.html#walresetbug). Opening the state converts an inactive WAL database in place. Only `SQLITE_BUSY` from the mode switch defers conversion to a later open; other failures reject initialization. The separate single-owner guard is unchanged, so a second Meridian service still cannot open the same `statePath`.

### Quota reset times

A bucket in `agy /usage` may omit `reset_time` or use Unix epoch zero as an unknown
reset sentinel. In both cases Meridian keeps the bucket and its utilization
and reports `resetsAt: null`. Other valid dates keep their timestamps, even if elapsed.
A supplied reset time must be a parseable date; malformed values still fail the quota refresh.
All other required fields stay required. Quota snapshots do not drive pool
cooldowns.

A quota refusal whose CLI text names its reset (`Resets in 3h36m50s.`) reports
that wait, capped at 24 hours, as `retry_after` or `Retry-After` and as the
pool cooldown of that model. An explicit "retry after N seconds" takes precedence;
a refusal with neither keeps the 60-second default.

### Participation in the Claude priority pool

The combined listener uses a private attempt API on the same backend instance.
It verifies the signed-in account and exact catalog slug before generation.
Native grants make the candidate ineligible. Existing agy client-tool grants
and durable state are required for pooled tool work. An internal namespace
separates its sessions and recovery scope from mounted Antigravity routes.

Effort selects the Google-hosted Claude slug only. It never supplies the CLI
effort flag. Absent effort selects the listed high variant as Meridian policy.
The client response keeps the requested Claude ID. The attempt commits before
any real output and joins failed runs before the dispatcher considers failover.
The existing completed-answer budget also saves first tool batches without a
client request ID. Exact paired history can recover the saved owner after a
restart; it cannot re-execute the tool. Missing proof fails closed for an
incomplete batch. A complete batch needs no proof; see *Consumed complete
batches* below.

## Completed-history recovery

This deliberately relaxes #1074's rule that a changed delivered history/batch
must keep the pending process and return 409. Production Claude Code stream loss
left complete client histories stuck behind that rule. Owner-approved 2026-11-22
(#1561), on the condition that Meridian never re-executes a client tool. A validated complete
history with known completed results is authoritative for the narrow joined
replay below; active or uncertain client actions retain their existing guards.

With native capabilities disabled, a complete validated tool history that changes
one idle pending owner's delivered prefix or batch retires and joins that owner
before cold replay. Model, session and non-`max_tokens` execution controls must
still match. Advisory `max_tokens` updates continue in place on both live
pending tool turns and reusable completed turns without restarting `agy`, and are
permitted alongside instruction, tool-catalog, or completed-history replays.
Mixed owners, mismatched model/session/execution controls and active HTTP
responses remain conflicts. Replay sends the supplied results as history; it
never invokes the old pending client calls.

Exact completed-result continuations interrupted by cancellation or retryable
failure (401, 408, 429, 499 or 5xx) can retry only after the failed process joins
and before another client tool was emitted. Other deterministic failures retain
the consumed-result conflict. Failure to record the recovery fingerprint logs an
error but cannot replace the original response status or Retry-After. Successful
result duplicate guards and response snapshots remain in force; native-capability work is never made replayable this way.

## Consumed complete batches

A consumed result used to stay a 409 until its 30-minute guard expired, unless
the exact request was retried. The client could not follow the guidance to
append the subsequent assistant response when it never received it: an
interrupted stream, a model switch, a Meridian restart or a steering message
after the results left the session failing on every model, and manual
compaction failed on the missing delivery proof.

The guard stops two responses from continuing the same results, and it stops
a replay after the consuming response requested client tools that the client
may have run without recording them. Meridian now records, per result, when
the consuming response ended (completed, cancelled or failed with a retryable
status) before any new client tool call reached the client. Such a result is
replayable for the same 30 minutes as the guard. A consumed batch replays when
all of these hold: no response that consumed it is still running and no other
request is recovering it (otherwise a retryable 409), every result is
replayable, the trailing results answer exactly the last assistant's tool batch
(every call once, nothing else), and no live owner holds those calls. The
replay ignores the exact-request identity of the retry permit, so a model
switch, a changed system prompt or a steering message recovers too. It runs the
complete client history in a fresh process with the results as history.
Nothing is delivered to an old pending call and no client tool runs again;
output that the earlier response produced but the client never recorded is
lost, as for any other replayed history. A deterministic failure or an emitted
client tool keeps the non-retryable 409, whose message now says to revert to
before those results, until the guard expires. A later response from the same
results that delivers a client tool call revokes the replayable record, so an
earlier retryable failure cannot reopen the replay. A response's process that
was aborted but has not exited yet still counts as running, so a replay waits
for it with the retryable 409.

Conflicts that a retry cannot fix carry `x-should-retry: false`; conflicts that
clear when the running response ends carry `x-should-retry: true`.

## History identity

`historyKey` (`antigravityProtocol.ts`) decides whether a request continues a
pending tool turn, reuses a warm process, restores a saved conversation or
matches a saved answer. It compares roles and blocks exactly, except that
assistant text blocks are compared with leading and trailing whitespace
trimmed. Some clients trim the assistant narration they send back, typically a
trailing newline before a tool call. Compared exactly, that read as a changed
history: with native grants off the warm process was retired and the whole
history replayed cold (`history-replay`); with native grants on the request
returned 409. Whitespace around text the model already produced does not change
what the conversation said, so the process continues. Only the comparison
trims; the history Meridian keeps, renders and replays is unchanged. Inner
whitespace, user and system text, tool calls and tool results stay exact.

Durable answers, native session prefixes and interrupted retry permits written
before normalization remain readable through an exact lookup with the previous
key. New records use the normalized key. Exact unfinished request guards are
still recognized as uncertain after an upgrade, and using a retry permit
clears both key forms for the request. The original scopes and expiry apply.

## Input and context budgets

Count incoming HTTP body bytes before JSON parsing, including base64 data.
Reject over-limit requests with 413. `MERIDIAN_AGY_MAX_REQUEST_MIB` defaults
to 8 MiB and caps positive safe integers at 256 MiB. This lets operators
allow larger encoded requests without relaxing attachment or token budgets.
It also governs the Responses expanded-history bound when resolving
`previous_response_id`; `AgResponseStore` (`store: true`) retains its separate
16 MiB per-entry and 64 MiB total local storage budget, so requests exceeding
16 MiB should use `store: false`.

Client tool schemas are embedded in prompts by default. Set
`MERIDIAN_AGY_INLINE_TOOL_SCHEMAS=0` or `antigravity.inlineToolSchemas: false`
to send names instead. Meridian stages the exact client tool schemas in a
process-owned workspace file and supplies its path in the prompt. The existing
file-viewer hook permits that exact path, never the CLI metadata directory or
another process's files. History loading still denies all tools. The file
holds the same catalog as the current `meridian_client` `tools/list`, so the
tool choice and parallel setting apply. A warm turn or tool-result continuation
that changes the tool choice stages a new file and references it. Per-call
validation still controls dispatch. Parallel entries require an exact tool name
and an explicit arguments object. Prompt and replay budgets still apply.

Keep the existing byte guard and apply a separate estimated token guard to
submitted inputs. The count endpoint and the guard use a conservative estimate
that charges ASCII at `bytes / 4` (`0.25` tokens/char), 2-byte UTF-8 code
points (`U+0080`–`U+07FF`: Latin Extended, Greek, Cyrillic, Armenian, Hebrew,
Arabic, and related alphabetic scripts) at `0.75` tokens/char (`0.375` per
byte), and 3+/4-byte UTF-8 code points (CJK, emoji, and other dense scripts) at
`1` token per UTF-8 byte. Neither supplies the provider tokenizer. Empirical
`agy 1.6.1` measurements on realistic prose put Cyrillic at ~0.23 tokens/char on
Gemini 4 Neon and ~0.38 on Claude Sonnet 5.5, while Hebrew/Arabic reached
~0.68–0.71 tokens/char on Claude Sonnet 5.5; `0.75` removes the former
2-token/char overestimation on Cyrillic without allowing a 180 KB Arabic/Hebrew
step past the ~64,000-token single-step cutoff on Claude.
This estimate can still reject dense 3+/4-byte Unicode inputs that fit the
former byte-only guard; the 52,000 step budget is a safety margin, not a
measured cutoff.
A separate estimated context budget reserves output space for the next input.
It charges the larger of two baselines:

- Local: every input Meridian wrote to the process (prompts, tool-result
  batches and image charges) plus all parent `agent_response` output `agy`
  reported for this conversation. This is the only baseline before `agy`
  reports any parent usage, for example on a fresh or restored process.
- Observed: the input, cache-read and output tokens of the latest parent
  `agent_response` model call `agy` reported for this conversation (including
  history priming calls), plus the writes that call cannot have seen. `agy`'s
  `input_tokens` excludes cache reads, so the observed baseline adds them. It
  does not add earlier outputs, because the next call's input already contains
  them. It also captures `agy`'s own system prompt, tool catalog and native
  file reads, which the local baseline cannot see. On single-step runs,
  non-parent child reports (`tool`, `subagent`, or a `conversation_id` that does
  not match an `init`/restored parent ID; frames omitting `conversation_id`
  follow `step_type`) do not replace the applied report or inflate local
  `outputTokens`; frames carrying a non-matching `conversation_id` also do not
  set `activitySinceReport` or block terminal write credit. Multi-step history
  loading and split replay (`acceptReplayFrame`) reject any `conversation_id`
  differing from an established parent ID (native subagents use the
  single-input policy).

Within a turn, Meridian holds the newest round of tool results on top of the
latest applied report. A round is the tool-result batches accepted between two
applied reports. When a report arrives after new writes, its round becomes the
held round. A report with no new writes keeps the round that was already held. The observed baseline is the reported
call's total, plus every write after that report, plus the held round. A stdin
prompt drops results that are not yet held from the count, because every call
after the prompt reads them.

A reported call cannot be credited with everything written before it, for
three reasons seen in live agy 1.5.13 traces:

- A large result is spilled to a file. The call after the tool step sees only
  the file pointer and reads the file in later steps, sometimes after it has
  reported.
- A report can arrive before the read it covers. In one live loop the order
  was: requesting call's report, client tool DONE, reading call's report,
  `read_file` DONE, then the report of the call after the read. That last
  report brings no new writes, so it keeps the round held.
- agy can split one model call's tool calls into several client round trips,
  so one call's results arrive as several batches. Holding only the newest
  batch undercharged a replayed live loop by a whole spilled result.

The rule does not track reads, so these gaps are accepted:

- A spilled result that agy reads only after a later round arrives, or a paged
  read of an older spill interleaved with client tool calls, is charged only
  through the local baseline once its round is replaced.
- A spill read that runs in parallel with the next client call is charged only
  through the local baseline when that call reports after its own result
  arrives. Late reports of this kind were not observed live (0 of 29 spills).
- After the last client round, that round stays held through native-only steps
  until another round arrives or the terminal-result credit below applies.

A report is applied only when its index is above the latest applied report's
index. A late report from an older call must not lower the charge, so a report
that is not applied changes neither the observed baseline, the held round nor
the record of activity since the report. Once an indexed report has been
applied, a report without `step_index` is not applied either. When no report
carries an index, every report is applied. Every report of an input arrives
before that input's terminal result, so this comparison, and the activity
indexes used by the terminal-result credit, restart with each stdin input.

At a successful terminal result no client tool is pending. When agy reported a
call after its last activity (a stdin input, an accepted result batch, or any
response, tool or subagent step, with or without text), that reported call is
the final one and has read every write, so the held round is released. When
agy produced activity after its latest report, the round stays held. An input
that ends without an applied report, such as an empty result, therefore leaves
the previous input's round held. Indexed frames
decide this by index: the latest applied report's index must be at least the
highest index of any parent activity frame. A requesting call's late report
that arrives after the final call's text therefore does not release the round,
even though it is the last frame before the result.

Any context-budget refusal (`checkContext` during history priming, warm resume
fallback failure, or live tool-result acceptance) and any upstream CLI
context-window refusal (`classifyAgFailure`) returns a non-retryable HTTP 400
`invalid_request_error` (`x-should-retry: false`) starting with `prompt is too long:`
without single-step shorten-message prose, so clients such as OpenCode classify
it as context overflow and run reactive compaction rather than failing the turn
or retrying a 502.

Reused processes take only new messages or results. A user message sent to a reused or restored
conversation describes the JSON as the new input and directs the backend to
use earlier answers and completed tool calls from the same conversation. The
warm admission estimate includes this prompt text and the native tool catalog,
but it renders attachments as placeholders, so it is only a pre-check. The
rendered continuation is checked again before Meridian writes it. When either
check finds that a continuation would exceed the budget, retire the cached
process and start a bounded fresh replay in the same request. Do not partially
resolve an oversized client tool batch.
The 180,000-byte default applies to cold replay and warm stdin input. Live
tool results travel over MCP and are not subject to the stdin step limit.
Their full content counts against the context budget and attachment limit.
An oversized newest typed instruction fails with a non-retryable 400
before changing the conversation. If that message needs reduction as part of
a later request's history, keep its head and tail and mark the omitted bytes.
Reduce tool result text largest-first, only until the frame fits. The marker
includes the tool name, call ID, original UTF-8 bytes and omitted UTF-8 bytes. Retain result IDs,
pairing, and non-text blocks; do not change the client history used for replay
identity. Stage all live MCP spill files before consuming any result in the
batch. If the live owner is lost, completed results use bounded cold replay.
Emit one count-and-byte summary per request that reduces or rejects
input, never the payload.

Each CLI process receives non-empty top-level client system text once, as a
workspace custom agent: `.agents/agents/meridian-<sha256 prefix>.md`. Meridian
writes the file atomically before spawn and selects it with `--agent` and
`--add-dir`. The CLI must confirm the agent in its init event before Meridian
sends any input. Cold and warm input steps keep the conversation and bridge
instructions but do not repeat the client system text. The estimated context
budget still counts the system text. The execution contract binds that text:
a change starts a fresh process, while an exact native restore recreates the
same agent in its claimed workspace. Agent files follow the workspace cleanup
and retention rules and are not on the file-read allowlist. Non-empty system
text over 600,000 UTF-8 bytes returns a non-retryable 400. This is Meridian's
bound, not a measured CLI limit. Requests without system text render as before.

Measured per-family context budgets derived from `agy 1.5.28` ACP windows:
- Gemini (`gemini-4-*`, `gemini-3.8-*`, `gemini-helium*`, `gemini-pro-orchestrator*`): 1,016,000 estimated tokens (from 1,048,576 ACP window; `gemini-helium*` uses the documented 1,048,576-token window, not a measured one).
- Claude 5.5 (`claude-opus-5-5*`, `claude-sonnet-5-5*`): 968,000 estimated tokens (from 1,000,000 ACP window).
- `gpt-oss-120b-medium`: 120,000 estimated tokens (from 131,072 ACP window).
- `claude-sonnet-4-6` and `claude-opus-4-6-thinking`: 230,000 estimated tokens.
- Unrecognized model IDs: 480,000 conservative fallback.
An explicit `MERIDIAN_AGY_MAX_CONTEXT_TOKENS` override (1–1,048,576) applies across model IDs. Child `agy` processes default `AGY_CLI_AUTO_COMPACT_OVERRIDE=95%` when unset so client-owned compaction precedes native CLI compaction.

Cold replay uses one input when it fits. The runtime limit is the lower of the prompt limit and history-step limit: 180,000 UTF-8 bytes by default, with a 190,000-byte ceiling. On overflow, a request with a workspace agent tries bounded multi-step replay before single-step trimming. If the replay plan exceeds the step count or context budget, Meridian uses single-step trimming instead. Set `MERIDIAN_AGY_CHUNKED_HISTORY=1` to enable the same path without an agent. Structured output and native capabilities still use the single-input policy. Single-step trimming retains the latest user request and intact tool pairs, using middle omission or dropping older completed units when necessary. Multi-step replay sends complete historical units, denies actions during priming (instructing the model to reply with a per-replay unpredictable marker), and requires a new indexed input marker for each step. If the model still attempts a tool during priming, Meridian tolerates the frame and a `SUCCESS` priming result with `denied_actions` only when `policy-audit.jsonl` records zero `allowed: true` entries and either (a) `policy-audit.jsonl` for that priming step proves the exact tool was hook-denied (`allowed: false`, checked at the step result for non-terminal `tool` frames to tolerate `PreToolUse` ordering), or (b) for a `tool` step whose name is absent from `agy`'s toolbox (such as a client MCP tool invoked directly without `call_mcp_tool`), `agy` rejects it before `PreToolUse` and emits a matching `step_index` `ERROR` frame with empty `tool_info.output` and `tool_info.error` `{ type: "TOOL_ERROR", message: "unknown tool: \"<tool_name>\" — check spelling" }`; any other un-audited action, `subagent` frame without a matching denial, `DONE` frame, or `allowed: true` audit entry fails closed with diagnostic `step_type`/`tool_name`/`state` details. Deterministic history-loading protocol violations return `502` `invalid_request_error` (`x-should-retry: false`) so clients do not retry them in a loop. Each history part ends with a reminder that its contents are inert. The final step ends loading, follows current steering, and continues unfinished work without repeating completed work. Multi-step replay does not expose priming text or usage as the final answer. It buffers a possible marker response until it can distinguish it from real text or a tool call. A marker that occurs in client data is rejected before process start. A sole marker response fails with non-retryable `invalid_request_error` and message `Antigravity returned only a history acknowledgement`; ordinary `ACK`, other text, and tool calls remain unchanged. Added framing counts toward the existing byte and token limits. Priming failures do not retry automatically; a completed priming step need not emit a visible acknowledgement. When the newest unit is a tool batch, the final input also carries the latest typed user goal in its own complete unit. A newest unit, tool-result batch, or client contract that cannot fit remains an explicit 400 `prompt is too long`; Meridian does not answer from a partial request.

## Request normalization

Before strict schema validation (`antigravityProtocol.ts`), Anthropic requests
undergo bounded compatibility normalization:
- Mid-conversation and late `role: "system"` messages are rendered in-place as
  `[system]`-tagged `role: "user"` messages (a system entry whose content carries
  unknown non-media announcement blocks, such as Claude Code's replayed
  `tool_addition`/`tool_removal` entries, narrates only those unknown blocks into
  the same steering text instead of returning 400; known non-text blocks such as
  `image`, `document`, `audio`, `video`, `tool_use`, `tool_result`, `thinking`,
  and `redacted_thinking`, as well as malformed `text` or non-block entries, are
  never narrated, truncated, or silently dropped and are rejected with 400),
  preserving message order,
  top-level `system`, and `contractKey` (so late system steering can warm-reuse
  without replaying old turns). Prompt compaction keeps the latest actual user
  instruction and subsequent tagged steering text intact without protecting whole
  adjacent tool-result messages from compaction. Steering provenance is tracked out-of-band on parsed text blocks; a literal user `[system]` prefix remains ordinary user text. Current instructions and subsequent steering that cannot fit one input use the default split (*Input and context budgets*) when eligible; otherwise they still return 400. Inline placement preserves content order even
  when synthetic `[system]` blocks coalesce into the immediately following `user`
  message to keep `tool_use`/`tool_result` pairing intact.
- Historical `thinking` and `redacted_thinking` blocks are dropped; `assistant`
  messages and historical `user` messages left empty after thinking removal are
  dropped, and a final `user`
  message that is empty after normalization is rejected (400). Trailing system steering may itself form the final user message; coalescing a non-empty system message with an otherwise empty user message is also valid.
- Unknown content blocks (such as `tool_reference`, `server_tool_use`,
  `web_search_tool_result`) are rendered as descriptive text while malformed
  known blocks remain strictly rejected. Each complete description is capped at 20,000 UTF-16 code units plus a truncation marker without splitting a surrogate pair. Unrepresentably deep unknown data returns 400.
- Hosted server tools without `input_schema` (`web_search_*`, `web_fetch_*`,
  `code_execution_*`, `advisor_*`, `tool_search_tool*`) with valid ASCII names (1-64 characters) and string descriptions are dropped; descriptions need no additional length bound because they are not forwarded. MCP tools (`mcp__*`) without `input_schema` keep their definition with a closed no-argument object schema (`{ type: "object", properties: {}, additionalProperties: false }`) because the MCP specification allows omitting it and invented arguments must be rejected. Retained tool schemas get a bounded (depth 32) JSON-Schema-aware recursive backfill over schema-valued keywords (`properties`, `patternProperties`, `additionalProperties`, `items`, `additionalItems`, `unevaluatedProperties`, `unevaluatedItems`, `contains`, `propertyNames`, `not`, `if`, `then`, `else`, `anyOf`, `oneOf`, `allOf`, `prefixItems`, `$defs`, `definitions`, `dependentSchemas`) without mutating literal data keywords (`const`, `enum`, `default`, `examples`): an `array`-typed schema without `items` gains unconstrained `items: {}` (Gemini rejects array properties lacking `items`). A valid `tool_choice` targeting only a dropped tool becomes `auto`, retaining `disable_parallel_tool_use`; malformed choices remain rejected. Dropped tools are exposed via the
  `x-meridian-dropped-tools` response header (first 16 names, comma-separated),
  with the number of distinct dropped names in `x-meridian-dropped-tools-count`, and logged once
  per request; client-executed Anthropic tools (`bash_*`, `text_editor_*`,
  `computer_*`, `memory_*`) without `input_schema` and malformed tool
  definitions remain rejected (400).
- Numeric `temperature`, `top_p`, and `top_k` are accepted and ignored (not
  forwarded to `agy`).

## Turn deadlines

`turnTimeoutMs` bounds each model and preprocessing phase independently. Delivering
client tools pauses the phase clock; accepting a complete result batch or
completing a history-loading step starts a new phase with the full allowance.
This lets long client-tool loops and multi-step cold history replays continue
when each model phase is healthy, even if their combined model time exceeds one
budget. A single stalled step still ends after `turnTimeoutMs`.
`pendingToolTimeoutMs` independently limits each client wait. `turnMaxDurationMs`
is an absolute per-turn cap including all phases and waits (default two hours),
also passed as the CLI print timeout. It is not reset on history-loading step
completion or tool-result acceptance.
Successful completion clears both clocks; a warm user turn starts fresh clocks.
Timer replacement clears the prior handle first, and the phase deadline is
validated before the absolute cap so invalid phase settings name the right option.

## Response usage

`agy` reports usage once for each model call it finishes, and one HTTP response
can contain several model calls. For example, a client tool result larger than
the inline MCP limit makes the model spend an extra `read_file` call before it
answers. The top-level `usage` of a Messages response (JSON body, streamed
`message_delta`, `onResponse`, the saved answer, and OpenAI Chat Completions /
Responses translations) is the
`input_tokens`/`cache_read_input_tokens`/`output_tokens` tuple of the latest
parent `agent_response` model call that response consumed. All three fields come
from that one call, so they describe the context size of the latest prompt.
Child `tool` or `subagent` usage frames—and any frame carrying a
`conversation_id` when no matching `init` or restored parent ID is established—do
not overwrite response `usage` (frames omitting `conversation_id` count as
parent when `step_type` is `agent_response`).

When a response consumes no parent model call, for example a second queued tool
call delivered on its own or a stop sequence reached before `agy` reports usage,
it repeats the latest parent call observed in the current turn. A new warm turn
clears that state before running, so a turn (or fresh run) that has observed no
parent call reports zeros. `cache_creation_input_tokens` is always 0.

Anthropic's convention sums all model calls (iterations) at the top level.
Meridian departs from it because clients such as OpenCode read top-level usage
as the current context size; summing doubled the reported context whenever
`agy` made an extra call. For the same reason the response carries no
per-iteration array, which those clients would sum again.

Telemetry keeps spend: each request's record (`/telemetry`, `onTelemetry`,
totals) sums every emitted model-call usage frame that response consumed
(including `tool`, `subagent`, and single-step child `conversation_id`
frames) plus the emitted usage of history priming steps. Multi-step history
loading and split replay (`acceptReplayFrame`) reject any `conversation_id`
differing from an established parent ID rather than accumulating it. Any call
whose usage `agy` never emitted or that was not consumed before termination is
outside that sum.
Saved-answer replay returns the stored usage unchanged and records no new spend.

## Client-tool allowance

The live conversation's cumulative client-tool count and MCP request replay
ledger are bounded by `MERIDIAN_AGY_MAX_TOOL_CALLS` (default 256, integer
1–65536, captured at runtime construction). Invalid explicit values fail
construction. Sequential and parallel calls share this allowance; an excessive
batch fails before any call is dispatched, and duplicate MCP request IDs replay
their original result without spending another call. The independent limits of
32 outstanding client calls and 16 calls per parallel batch remain unchanged.
This is Meridian's bridge allowance; native CLI/provider limits are unchanged;
raising it retains more conversation/replay data until that run is retired.
The existing completed-conversation reuse cutoff (128 client calls) is unchanged.
A restored live process starts a fresh counter; this is not a persistent native
conversation lifetime ledger. Model/turn and pending-tool deadlines remain
independent of the allowance.

## Streaming response hold

Streaming Messages responses hold committing HTTP `200 text/event-stream` until
the first validated deliverable output arrives (`text` chunk after stop-sequence
buffering, validated `tool_use` batch after `tool_choice` checks, or valid empty
completion after `forcedAgTool` validation) or `MERIDIAN_AGY_STREAM_HOLD_MS`
elapses. Usage events, discarded forced-tool text, and pre-validation errors
(such as 401/429/502/503 or 422 structured-output stop collisions) never commit
the stream; failures before commitment return their real HTTP status and
`Retry-After` as JSON so upstream gateways can fail over.
Claude priority-pool attempts skip this hold: their attempt lifecycle already
commits before any real output (*Participation in the Claude priority pool*).

`MERIDIAN_AGY_STREAM_HOLD_MS` defaults to `45000`, caps at `90000`, and treats
`0` as disabled (immediate commit); trimmed strings that are empty or not
non-negative base-10 integer literals fall back to `45000`. No SSE `ping`
heartbeats emit during the hold; once `200` commits (on validated output or
timeout), `message_start` and 10-second `ping` heartbeats begin and any later
failure is delivered inside SSE `event: error`. Foreground OpenAI streaming
routes (`/v1/chat/completions`, `/v1/responses`) propagate pre-commit statuses,
while already-queued background Responses jobs record failures in the job object.

## Known limitations

- **Platform verification.** Authenticated acceptance exists on macOS arm64
  (agy 1.2.7, Pi 0.72.1, OpenCode V1 1.18.31) and, for the core, Pi-client and
  account-settings gates, on Linux x64 (agy 1.5.5, Pi 1.5.2, 2026-11-12; agy
  1.5.13, Pi 1.3.0, 2026-11-22; agy 1.5.27, 2026-12-09). Linux live evidence also covers agy 1.5.17
  with OpenCode 2.4.1. Runtime admission checks the account configuration
  and model catalog; launch and stream errors remain fatal. The CLI version
  is diagnostic. The TSV configuration requires one empty row each for
  `customModelsConfig`, `modelProvider`, and `gcp`, and one `useG1Credits` row
  with the exact value `false`. The frozen macOS gates still pin the 1.2.7 binary hash and
  need fresh evidence for the current protocol. Windows remains unverified.
- **Active-task reattachment** after a restart and **automatic reconciliation of
  uncertain tool outcomes** are unfinished; an unclean restart returns 409 with
  recovery guidance instead.
- **Background jobs are not restart-resumable.**
- **CLI-exposed controls only.** No exact output-token caps, numeric thinking
  budgets (opt-in approximate mapping via `MERIDIAN_AGY_ADAPT_THINKING_BUDGETS=1`
  to the closest discovered Gemini effort variant, preferring `-high` over `-low`
  when `-medium` is absent; without numeric thinking, explicit
  `-low`/`-medium`/`-high`/`-xhigh` suffixes remain authoritative over
  `output_config.effort`, while unsuffixed explicit effort clamping/Gemini slug
  selection remains active and emits `x-meridian-effective-model` /
  `x-meridian-effective-effort` when rewritten), sampling controls (numeric `temperature`/`top_p`/`top_k` are accepted and ignored) or native
  media APIs; documents/speech/video go through local conversion.
- Some provider-specific plugins, hosted-tool/file contracts and client versions
  still need adapters and acceptance tests.
