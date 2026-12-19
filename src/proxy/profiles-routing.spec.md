---
id: profiles-routing
type: module-design
status: active
title: Profiles, auth and account routing
parent: architecture
---

## Responsibility

Own the operator's **Claude accounts** and decide which one serves a request:

- profiles — resolve, list, add, rename, switch, browser/pasted-code OAuth
  login, token refresh/health, plan and usage facts, and the cross-process
  profile config store (`profile*.ts`, `auth*.ts`, `tokenHealth.ts`,
  `tokenRefresh.ts`, `oauth*.ts`,
  `planAllowance.ts`, `credentialsMode.ts`), the account each profile is
  signed in to (`organizationName.ts`), profiles signed in to one account
  (`duplicateProfiles.ts`), the post-sign-in re-read state
  (`profileFactsRefresh.ts`) and each credential's login history
  (`authLifecycle.ts`);
- routing modes (`routing.ts`): `active` (default), `sticky` (rendezvous
  hashing), `priority` (fail-over pool) and `active+priority`, plus
  follow-another-instance mode (`followActive.ts`, with its usage figures in
  `followUsage.ts`);
- per-profile rate-limit and exhaustion tracking (`rateLimitStore.ts`,
  `limitDetection.ts`) and priority routing attestation verification
  (`priorityAttestation.ts`).

## Boundary

- Does not import `server.ts`, `session/` or adapters. The core supplies the
  session/assignment key and performs dispatch and failover. One deliberate
  exception to the downward flow: `profileCli.ts` (the `meridian profile` CLI)
  calls `chatgpt/seatCli`, because one CLI covers Claude profiles and ChatGPT
  seats.
- Rate-limit facts are **keyed per profile**, and `profileId` is a required
  argument, so no call site can read one account's window for another. A
  profile switch clears nothing; `/auth/refresh` clears only its own profile.
  The one fact scoped wider is a priority exhaustion mark from a quota
  refusal, which also lands on the profiles verified at that moment to hold
  the same account (see *A quota refusal speaks for every profile signed in
  to that account*); the windows, spent records and usage snapshots behind it
  stay per profile.
- The `x-meridian-profile` pin always wins over any routing mode.
- Claude profiles never hold ChatGPT credentials (those live in
  [`chatgpt-backend`](chatgpt/SPEC.md)). The combined Claude priority pool may
  select the single signed-in agy account for exact Claude model matches.
  agy does not become a Claude credential or join Claude quota accounting.

### Antigravity in the Claude priority pool

In combined mode, explicitly put `agy-account` in the existing priority
order. The token at the end follows all Claude accounts, including unlisted
ones. Else it precedes the next named Claude account. A real account with the
same ID prevents enrollment. Manual Claude active priority and pins stay
unchanged. Attested keyed requests can use agy after exact catalog and request
compatibility checks. No agy attempt substitutes another model or tier.

A visible OpenCode V2 child can enter the pool on its own leased route,
regardless of agent mode. Child proof does not promote a healthy assignment,
repair a missing mapping, or clear a blocker. Publish the current child
prompt digest and ordered host record time, including when Claude refuses
before output and agy answers. The existing timestamp field uses a separate
numeric range for child times, which do not count as human-turn timestamps.
A different proof at or below the recorded child time cannot start inference.
A repeat on an agy route remains cache-only unless it carries the owner's
client-tool results. Existing affinity and pre-output failover rules apply.

A verified newer automatic textual checkpoint without trailing tool results
can advance only the existing agy assignment on its exact model and effort.
It cannot enroll a route or fail over to a different owner. A repeat is
cache-only. The compaction request itself keeps its existing routing.

Both stores use the existing attempt claim and priority assignment fields.
An agy assignment uses a reserved, route-specific key which has no Claude
mapping. Stage it before output and finalize under the same attempt token.
Do not fall back on partial output, exposed tools, cancellation or uncertain
publication. Count agy output when the CLI produces it, even if a subsequent
refusal clears buffered events before delivery. A cancelled, unexposed attempt
can release its claim after a confirmed rollback. Only provider quota refusals
bench agy. Local capacity and account checks never update quota marks, but can
shorten the reported pool wait without replacing the last account refusal.

Tool rounds stay with their owner while it can take them. Validate an
incomplete batch of paired client results against the saved agy delivery
witness; missing or expired proof returns a conflict, not a new inference or a
Claude retry. A complete batch needs no witness: it is finished client history
(see [`antigravity-backend`](backends/SPEC.md)). A backend transition on a new
eligible turn replays the full supplied history. Do not mix old and new writers against
a shared store or downgrade with outstanding agy tool rounds.

Unattested work that holds the session's turn leases continues an agy-owned
route that a human turn assigned on agy as fresh work. An example is an OpenCode V2 model loop that a
`synthetic` entry (background result, reply check, continuation prompt) starts
after an `assistant` reply. agy holds that conversation; a move to Claude is a
backend transition, which only a new eligible turn may make. Its one candidate
is agy. The work has retention authority only: it never promotes, never
advances the human high-water mark and never supersedes or clears a blocker,
so an unsuperseded blocker still answers 409. A client retry of an answered
request replays the saved answer. A repeat of the recorded human or child turn
without client-tool results, unattested work on a child route, and unattested
work without the turn leases (an adapter-declared auxiliary request) stay
cache-only.

An unpinned, keyed Claude request to /v1/messages can also make a fresh
Claude replay when the trailing results are all agy IDs and match the last
assistant's complete tool batch exactly, with no duplicates. The durable route
must have neither an agy assignment nor an open attempt. The client-selected
Claude route then treats the complete batch as history, not as work to run or
deliver to agy. The same replay applies to a route with an agy assignment when
agy cannot take the request, for example after OMO runtime fallback moved the
turn to a model or tier that agy does not serve; otherwise the session stayed
in conflict on every model. While an agy response, a recovery or an aborted agy
process still runs from those results, that replay answers 409 with
x-should-retry: true instead. Other owner conflicts return 409 with x-should-retry: false;
durable lookup failures still return 503. Pool enrollment is unchanged.

User-facing behavior: `docs/profiles.md`. Throttling and `[1m]` bench scope:
[`architecture`](../../ARCHITECTURE.md) → *Throttling Contract*.

## Decisions

- **Automatic account switching is opt-in.** Several users explicitly do not
  want it, so the default stays `active`. `MERIDIAN_ROUTING` /
  `MERIDIAN_PROFILE_ORDER` fall back to settings; unknown ids are logged and
  unlisted profiles go last — a typo must never change routing.
- **Priority keeps cache affinity.** An existing session stays on a healthy
  account (prompt cache is per account); each profile is tried at most once per
  request; an exhausted pool surfaces the last-tried account's error; only new
  conversations drain back to a recovered preferred account
  (`priorityFailback: next-user-turn` additionally allows an attested human turn
  to fail back).
- **Every unfinalized durable priority attempt settles**, for Claude and agy,
  streaming and non-streaming alike. It settles as `"block"`, recording the
  blocked-attempt evidence, when the attempt exposed output, structured
  output or a tool side effect, or holds a pending or uncertain publication.
  It settles as `"release"` when it failed or was cancelled before any
  exposure or publication. That covers a Haiku thinking validation rejection
  (released early, before the validation error returns, so the client can
  correct and retry the same attested turn), a pre-exposure account failure
  and an unexpected throw before stream handoff. A terminal that finalizes
  publication needs no settlement. Normal and error returns settle before the
  dispatcher returns or the stream ends. Streaming cancellation and
  unexpected stream failure settle before `outerCompletion`,
  `finishRequest()`, `liveAttemptRoutes` cleanup and turn-lease release, so
  the next queued request of the conversation sees the settled state. No
  `ownerToken` outlives its request. A noncanonical tool terminal or
  recovery withheld before durable priority publication reports that cause
  instead of a mapping-change error, in the stream terminal, the stream
  catch recovery and the non-stream recovery alike.
  One exposed attempt settles as `"release"`: a passthrough cut retry that
  Meridian ended with its retryable error (see [`proxy-core`](SPEC.md)), on a
  client wire that completes a tool call only at its block stop. Those wires
  are Anthropic Messages (`content_block_stop`) and the Responses translation
  (`response.output_item.done`). Claude Code abandoned every client tool call
  the attempt streamed and no terminal pair followed, so on those wires the
  client gets no complete tool call and keeps none of the output. Its retry of
  the same request then runs instead of answering 409. Chat Completions has no
  per-call completion marker, and a client may run a call as soon as its
  arguments parse, so a cut retry there settles as `"block"`, as on any other
  internal hop. An attempt whose publication is pending or uncertain when it
  settles also settles as `"block"`; settlement reads that state itself, not
  the state when the error frame was sent.
- **A durable attempt blocker fences the blocked request, not the
  conversation.** The blocker exists to prevent automatic replay of an exposed
  request — a request that produced output or ran a tool never runs again, on
  another account or on the same one. It used to stop every request without a
  strictly newer attested human turn. OpenCode internal work (background-task
  wakes after an assistant reply, restart notices) never carries such a turn,
  so one dropped stream left the conversation answering retryable 503s until a
  person typed. In OpenCode V2, a human message followed only by trailing
  `synthetic` entries with no `assistant` entry between them is still
  attested as that human turn (so a subagent result appended before the model
  loop starts does not strip the human attestation); if an `assistant` entry
  lies between the `user` message and the `synthetic` entries, the loop was
  started by the synthetic entry alone and still fails closed. When this process blocks an attempt, it keeps the blocker's
  generation, the account the attempt exposed on and the blocked request's
  message hashes. A later request that cannot supersede the blocker runs
  retain-only when all of these hold: that evidence matches the current
  blocker, the exposed account is the route's account, and the request's
  messages extend past the blocked request's messages. Its one candidate is
  the route's account, with no failover or failback. Its claim keeps the
  blocker and its generation, and its terminal publication settles the claim
  without clearing it. Every other such request (a resend of the blocked
  request, signed or not; work after a blocked turn that exposed on another
  account; any blocker this process has no evidence for, as after a restart)
  answers 409 with x-should-retry: false and a message to send a new message.
  The evidence is process-local because the bookkeeping schema has no field
  for it. A strictly newer trusted human turn still supersedes and clears the
  blocker. A route with no assignment has no account to retain and answers the
  same 409. agy-owned routes never take retain-only claims; a strictly newer
  trusted human turn supersedes their blocker as on Claude routes, where
  formerly any agy blocker rejected every later request.
- **Settled blockers expire after 30 minutes.** A blocker protects against
  automatic replay of an exposed request; 30 minutes (`PRIORITY_BLOCKER_TTL_MS`)
  exceeds every automatic client retry window and first-progress watchdog.
  A settled blocker (`blocked = 1`, `owner_token` null) whose `updated_at`
  is older than 30 minutes expires: the session GC sweep deletes the row and
  advances its `priority-attempt:<route>` fence slot, and the request path
  and `claimPriorityAttempt` ignore an expired settled blocker before the
  sweep runs so a request on that route (including child sessions and
  post-restart routes) is admitted as a new attempt. Owned (`owner_token`
  non-null) or unblocked attempts never expire.
- **An owner token left by a dead process becomes a blocker.** A request
  holds its session's in-process and cross-process turn leases before it
  routes, so no other turn of that session runs anywhere meanwhile. If such a
  request finds an owner token on its route and no dispatch for the route runs
  in this process, it settles the token as a blocker, as the dead owner would
  have. Formerly that token answered a retryable 503 to every request without
  a newer human turn, across restarts. A request that does not hold the leases
  (an adapter-declared auxiliary request) never reclaims, and a token that a
  live dispatch holds still answers the retryable 503.
- **Work without promotion authority leaves a refusing account.** Unsigned,
  replayed or tool-continuation work never fails back and starts on the
  route's account. When no blocker exists and that account refuses before any
  output, or is already benched, the request fails over through the pool and
  publishes the new account like a signed turn. The cross-account invariant is
  about exposed attempts, and a refusal before output exposes nothing.
  Meridian's own refusal or bench is the authority for the move, so the
  client's unsigned word cannot choose the account. Formerly such work had
  only the route's account, so an exhausted account failed every
  background-task wake until a person typed, while another account had quota.
  A weekly-reserve hold or Extra Usage still keeps such work on its account.
- **`active+priority`** puts the manually active profile first and the priority
  order behind it, and the active profile **outranks** an existing session
  assignment: here the head moves only because a human or supervisor moved it,
  and moving running conversations is what they moved it for. Affinity still
  applies below the active profile, so an outage costs one cold cache rather
  than one per turn.
- **Keyless affinity.** The priority assignment key is the root session id, else
  `fp:<fingerprint>`, else none. It is only an *account* key, never a session
  key, so a collision merely shares an account. Subagents use their root
  session and stay on the parent's account. Assignments are an LRU (cap 5000);
  keyed routes are additionally durable in SQLite bookkeeping.
- **A restart keeps a running conversation on its account.** The LRU lives in
  process memory, so after a restart an unattested session (Pi, Oh My Pi,
  OpenCode without its plugin) has no assignment. The account holding the most
  recently used mapping (`<profile>:<session>`) of the conversation's root or
  of the request's own key stands in for it; otherwise the conversation would
  start on the head of the order and replay its whole history there, though
  its prompt cache is warm on the old account. The root counts because a
  subagent keyed apart has no mapping on its first request, and its dispatch
  would assign the head of the order to the whole conversation. The stand-in
  only retains, like the lost assignment: a benched or removed account still
  falls through to the order, and it never grants promotion authority. A store
  read error answers 503, like the durable route lookups beside it, rather
  than guessing an account.
- **Keyless forks share the parent's account on purpose.** This deliberately
  diverges from the session-resume guard, which forces keyless `fork-` /
  `subagent-` requests to replay fresh: a *session* collision would
  cross-contaminate history, while an *assignment* collision only pins two
  conversations to one account and keeps its prompt cache warm. Do not "fix"
  the two into consistency.
- **The weekly reserve is approximate and never fetches.** A profile with a
  `weeklyReserve` percentage (`MERIDIAN_WEEKLY_RESERVE` wins over the setting)
  leaves the pool-routing candidate list once the newest observed `seven_day`
  utilization, from SDK rate-limit events or the cached OAuth snapshot, reaches
  100% minus the reserve. It adds no usage requests, because the usage endpoint
  rate-limits. A reading past its reset is ignored, so the hold lifts at the
  reset without new data; a reading with no reset counts for one hour, because
  a held profile gets no traffic that could refresh it. A profile with no
  reading is never held, and a newer reading without a utilization figure does
  not lift a hold, since it says nothing about the level. Unlike exhaustion, a
  held profile is not a last resort: when every pool member is held the request
  gets 429 with the earliest reset as a capped `Retry-After`. Retain-only work
  (no promotion authority) keeps its route even while held, because the
  alternative is failing it. Cache-keepalive beats skip held profiles. Pins and
  the `active` / `sticky` modes ignore the reserve. Invalid values and reserves
  naming no profile are logged once and ignored.
- **Extra Usage is a last resort under pool routing** (`claudeExtraUsage` /
  `MERIDIAN_CLAUDE_EXTRA_USAGE`, default `reserve`). An account whose next
  turn would be paid with Extra Usage moves behind every account with plan
  allowance and is no home for an existing assignment, so a conversation on
  it moves on its next turn; when no account with plan allowance can take
  work, the pool keeps its order. The evidence is already observed, never
  fetched (the usage endpoint rate-limits): the newest of the SDK's
  `isUsingOverage` from an account-wide bucket (`five_hour`, `seven_day`,
  `default`, `overage`; a per-model bucket such as `seven_day_opus` says
  nothing about other models, as in #1524) and a cached OAuth snapshot whose
  `five_hour` or `seven_day` window is at 100%. `extraUsage.isEnabled` is not
  consulted: Team seats can report it off while organisation overage serves
  them (#1347). A reading past its reset, or one with no reset older than an
  hour, says nothing. `never` drops such accounts and answers 429 with the
  earliest plan reset as `Retry-After` when none is left; it is not a spend
  cap, because evidence arrives only after a paid turn and retain-only work
  still runs on the account. `immediately` changes nothing. Retain-only
  work keeps its route, as with the weekly reserve. Cache-keepalive beats
  skip such accounts under every mode. The three words match the ChatGPT
  Codex credits policy.
- **Cooldowns are layered:** Anthropic's named reset first, then the profile's
  own observed window (5-hour or 7-day, capped per window), then a 10-minute
  default. An OAuth-usage refinement may only *extend* a cooldown, runs only at
  full utilization, is not awaited, and is skipped for non-`claude-max` and
  billing refusals.
- **A fresh usage reading after a quota mark lifts it, even if `resetsAt` did
  not change.** External resets (made outside this Meridian process, without a
  re-login or `POST /v1/usage/quota/reset`) can drop a bucket from 100% to 0%
  and `allowed` while keeping the same weekly `resetsAt`. Each quota mark in
  `ProfileExhaustion` therefore keeps internal, non-exported metadata
  (`markedAt`, identified offending `buckets`, `quota`, any overlapping
  `nonQuotaUntil`, any overlapping `unidentifiedQuotaUntil` from empty-bucket
  quota refusals, and a per-mark generation `token`), so recovery stays
  accurate past `SpentStore`'s 6-hour TTL and on shared-quota twins. When a
  fresh, non-stale OAuth usage reading arrives via `/v1/usage/quota`,
  `/v1/usage/quota/all`, or the owned server's low-rate benched-profile refresh
  (15-minute cadence, skipped under `MERIDIAN_CREDENTIALS_READONLY` and
  `MERIDIAN_FOLLOW_ACTIVE`, cancelled on `close()`, never run in
  `createProxyServer()` tests) with an observation timestamp strictly after
  `markedAt`, it lifts the mark through the shared health-clear path when every
  offending bucket is explicitly observed below 100% (and below any configured
  `weeklyReserve` threshold for `seven_day`), no live account-wide window is
  still exhausted, and no live blocking SDK or overage rejection remains
  (ignoring pre-reading SDK entries for the cleared bucket). Overlapping
  unidentified quota refusals (merged in either order) keep
  `unidentifiedQuotaUntil` live and block both usage-based lifting and
  benched-profile refresh until that expiry passes; expired
  `unidentifiedQuotaUntil` does not block clearing. Callers with an
  `onFreshSnapshot` observer that join an already in-flight usage fetch
  (including one started by an observer-free caller such as cooldown
  refinement) are registered on that in-flight entry and invoked with
  `Math.min(requestStartedAt, snapshot.fetchedAt)` (with per-observer error
  isolation) when the fresh non-stale snapshot resolves. Adopted non-stale
  `MERIDIAN_FOLLOW_ACTIVE` snapshots pass a conservative lower bound
  `Math.min(requestStartedAt, snapshot.fetchedAt) - OAUTH_USAGE_UPSTREAM_TIMEOUT_MS`
  because the leader stamps `fetchedAt` after its upstream fetch completes.
  Cached/stale/pre-mark snapshots (including in-flight fetches started before
  the mark), unidentified marks, non-quota marks (such as `billing_error`), and
  unrelated low buckets never lift a mark; the immediate post-refusal
  refinement fetch does not lift either (unless an observer-bearing caller
  joins it), and when it finishes it only refines a profile or shared-quota
  twin whose current live mark still matches the exact `(token, markedAt)`
  captured when that refusal marked it, so a delayed refinement never
  re-benches a cleared or superseded mark. Model-scoped and profile-wide marks
  are evaluated independently (model marks first). No new HTTP route or
  response field is added.
- **A per-model weekly refusal benches only that model.** When Anthropic
  names a per-model weekly bucket (`seven_day_opus`, `seven_day_sonnet`,
  `seven_day_fable`, or `seven_day_overage_included`, the SDK event's name
  for the included Fable allowance that Claude Code reports as its "Fable
  limit") for a refused request of that same model family, pool
  routing skips the profile only for requests of that family (the tier
  `mapModelToClaudeModel` sends the request to; Mythos is fable), until that
  bucket's named reset, else its own exhausted window, capped like `seven_day`,
  else the 10-minute default. Other models keep using the profile. An inferred
  (`cached_usage`) bucket, an unknown one, or one naming another family keeps
  the profile-wide bench: a wrong per-model guess would keep sending every
  other request into an account that refuses them all. A confirmed reset that
  clears the bucket lifts its model bench. `/profiles/list` (pool modes) and
  `/profiles/health` list these as `exhaustedModels`
  (`{id, modelFamily, until, reason}`); `exhausted` keeps profile-wide marks
  only. The `spent` record (`/v1/usage/quota/all`, `/profiles/list`,
  `/profiles/health`) keeps its fields and adds `modelFamily`
  (`"opus" | "sonnet" | "fable" | null`): non-null exactly when this refusal
  took the per-model path, so the profile is benched for that family alone.
  `diagnosis.bucket` cannot say that on its own, because a rejected SDK event
  from an earlier refusal can name a bucket this refusal was not benched for.
- **Included Fable allowance recovery extends fresh-usage recovery.** For
  `seven_day_overage_included`, fresh-usage recovery checks the exact bucket's
  percentage in the provider's grant data (`bankedResets.grants[*].percentUsed`)
  instead of `windows`; a generic `seven_day_fable` row alone does not
  identify that bucket, and a full `seven_day_fable` window or a contradictory
  `cedar_ember.exhausted` entry prevents lifting. For `seven_day`, a
  contradictory `cedar_ember.exhausted` entry or 100% grant usage likewise
  blocks lifting, while a pre-reading `overageStatus: "rejected"` attached to
  the same rejected `seven_day` SDK entry does not block recovery once included
  weekly headroom returns.
- **Account identity is Meridian's own record, re-read per credential.**
  `GET /api/oauth/profile` supplies the organization name, account and
  organization UUIDs and email; they are kept in `organizations.json` beside
  settings (never in a credential file, which Claude Code owns and rewrites),
  keyed by profile, with the stored access token's expiry they were read for.
  The page path only reads the file; a record is refreshed in the background
  when it is a day old or when the stored token changes (login, re-login,
  renewal), and a finished Meridian sign-in reads it at once. The file is
  replaced atomically (temporary file + rename, owner-only).
- **Only a record read for the current token is trusted.** The shown email
  comes from that account read in preference to `claude auth status`, whose
  cached email still names the previous account after a Meridian sign-in; a
  record read for an earlier (or unreadable) token falls back to
  `claude auth status` and contributes nothing to duplicate detection, so a
  profile re-logged into another account with `claude login` is never flagged
  from its previous account's record.
- **A failed check leaves Claude login unverified.** `meridian profile list`
  distinguishes subprocess and provider failures from an explicit logout.
  Claude Code can exit 1 with valid `loggedIn: false` JSON. The background
  cache accepts that answer when neither output stream reports a provider
  connection failure. On failure it retains the prior status and retries with
  the existing backoff. An unexplained missing quota observation is an upstream
  error. A confirmed missing credential stays `no_token`.
- **Login history is Meridian's own record, per credential.**
  `auth-lifecycle.json` beside settings (Claude Code owns and wipes the
  credential file) keeps, keyed by the credential store's `refreshKey`: when
  the current grant was obtained and whether Meridian performed the login
  (`login`) or found it on disk (`observed`, timed when noticed), Meridian's
  last renewal of that grant, the last deadline seen, a truncated SHA-256 of
  the refresh token (never the token), and when and why authentication was
  first found failing. A rename that moves the credential directory moves
  the record, and removing a profile deletes the records of the credential
  directories it removed. Every transition is logged and stored in
  diagnostics under `auth`.
- **Writers serialize across processes.** The server and
  `meridian profile login` both write the file. Each update reads, applies
  and publishes under one exclusive lock file (`lockedFile.ts`, shared with
  `profileConfigStore.ts`), so no transition is overwritten by a stale copy.
  A file that cannot be parsed is never replaced, and a held or failed lock
  leaves the file as it was. Reads for display take no lock.
- **The history never holds up a request.** Token refreshes and
  `/profiles/list` queue their history writes in the background, one at a
  time, and never await them; `/profiles/list` shows the record the
  observation leads to before it is written. A lock left behind by an
  interrupted writer therefore costs only skipped history entries, never a
  slower refresh or page. Only `meridian profile login`, a rename and a
  removal wait for the lock.
- **Only a grant rejection is a logout.** A refresh answered with RFC 6749
  `invalid_grant` is `refresh_rejected`, and only when a successful re-read
  shows the refused refresh token is still the stored one, twice, 750 ms
  apart (another Claude Code process may have just rotated it). Other OAuth
  errors, statuses without that code, outages and unreadable stores record
  nothing: unknown stays unknown. A credential read successfully with no
  access token is `credentials_cleared`.
- **A new grant replaces the record.** The refresh token identifies the
  grant: a different one with a different deadline, nearer or later, is a
  new login (`new_grant`, `observed`); with the same deadline it is the same
  grant rotated elsewhere; where either side's token or deadline is unknown
  and what is known differs, the record keeps no login time
  (`credential_replaced`) rather than a wrong one. A new grant or a Meridian
  login drops the previous grant's renewal time, deadline and logout.
- **A refused renewal still serves.** Its access token keeps working until it
  expires, so until then `/profiles/list` keeps `loggedIn` and the card says
  "Renewal refused, stops in …" next to the access-token countdown. Only
  after that expiry, or for a cleared credential, is the account logged out
  (`loggedIn: false`, "Logged out … ago").
- **Duplicate badges are informational.** `duplicateOf` /
  `duplicateBasis` on `/profiles/list` name profiles holding one account: a
  Claude account is account UUID **and** organization UUID (email **and**
  organization name only while the UUIDs are unknown); a ChatGPT seat is its
  seat id, or the same email in the same workspace; email alone never matches,
  and providers never match each other. Nothing is removed, renamed or
  excluded because of a badge.
- **A quota refusal speaks for every profile signed in to that account.**
  Profiles holding one Claude account hold one quota, so under pool routing a
  quota refusal on one marks every other such profile exhausted until the same
  reset (and the OAuth-usage refinement extends them with it), and the
  request's remaining candidates skip them instead of spending an attempt each
  to hear the same answer. The proof is stricter than the badge's: the account
  UUID **and** organization UUID only, never email and organization name, and
  only from records read for the access token each profile stores at the
  moment of the refusal, the refused profile's own included
  (`organizationRecordCurrent`). A profile re-logged into another account with
  `claude login` still carries its previous account's record until the
  background re-read lands, and benching it on that record would park a
  healthy account until someone else's reset. Credentials are read only for
  profiles whose saved record already names the refused account, so a fleet
  without twins pays no read. A failed lookup benches no one beyond the
  refused profile. Billing and other refusals stay per profile: only a quota
  refusal carries a reset that is the account's own.
  A per-model weekly refusal benches each such profile for that model family
  only, the same way it benches the refused profile.
- **A finished sign-in reports its re-read.** Every completed sign-in marks the
  profile `factsRefresh: updating` before the route answers, re-reads account,
  usage and auth status, then clears it or reports `failed` with the reason for
  five minutes; a newer sign-in supersedes an older run, and rename/removal
  forgets it.
- **Sticky routing is stateless** (rendezvous hashing): stickiness survives
  restarts without a persisted map, and adding a profile moves only the
  sessions that hash to it.
- **The default Claude context is checked only while a request can reach it**
  (#1471). With profiles configured, `resolveProfile` never yields the implicit
  `default`, so the CLI's start-up `claude auth status` pre-flight runs only
  when no profile exists or an effective profile has no credential override of
  its own (a bare `claude-max` profile, or an `api`/`oauth-token` one without
  its key or token), and the 45 s auth keepalive refreshes the default context
  only once no profile is left (`usesDefaultAuthContext`,
  `authKeepaliveTargets`). A signed-out host login therefore neither stops nor
  warns a profiles-only instance; the active profile's sign-in state surfaces
  on `/health`, and every profile's on `/profiles/list` and in the keepalive's
  log. A profile without an override is cached under its own id, which the
  default-context refresh never served, so the keepalive skips it and requests
  refresh it.
- **Banked resets are explicit-only** (owner-approved 2026-10-26, #1429).
  `GET /v1/usage/quota/all` lists each Claude profile's grants; only
  `POST /v1/usage/quota/reset` with an explicit `profile`, `grantId` and
  `requestId` redeems one. Meridian never redeems automatically (not on a
  refusal, failover, cooldown or poll) and never retries the mutation: a reset
  spends a scarce grant, and Anthropic does not promise to deduplicate it.
- **One redemption per profile, remembered per request ID.** While a
  redemption is in flight for a profile, any other for that profile gets 409
  `reset_in_progress` with no upstream call. Once the mutation POST has been
  dispatched, its outcome — confirmed, rejected *or uncertain* — is remembered
  in memory by (profile, requestId), bounded (256 entries, oldest evicted) and
  for 15 minutes. A repeat with the same requestId and grantId replays that
  response with `replayed: true` and sends nothing; the same requestId with a
  different grantId is 409 `request_id_conflict`. Uncertain outcomes are
  reported as `indeterminate: true`, never as success or failure, and replaying
  them is the point: a blind client retry after a lost response must not spend
  a second grant. Failures before dispatch (no token, unreadable organization)
  are not remembered, since nothing was sent. A restart forgets the ledger.
- **A confirmed reset is an explicit exception to "refinement may only extend
  a cooldown" and "a profile switch clears nothing".** Only a fresh (not
  replayed) `result: "reset"` may clear local state, and only the SDK buckets
  the provider lists in `cleared`, plus spent/exhaustion marks for that same
  profile whose reported bucket was cleared and that are quota refusals within
  the expected window. Uncleared weekly/model buckets, independent overage
  state, unknown-bucket and non-quota refusals, and other profiles are
  untouched; `already_used`, other results and uncertain outcomes clear
  nothing.
- **Usage reads resolve the profile type first.** `/v1/usage/quota`,
  `/v1/usage/quota/all`, cooldown refinement and redemption run
  `resolveProfile` before touching credentials, so a profile whose type is
  inferred from `oauthToken` (or mislabelled `claude-max` with a token) reports
  type `oauth-token` / `not_oauth` instead of reading the host's on-disk OAuth
  account under its id, and `/v1/usage/quota` returns `oauth: null` for any
  non-`claude-max` target.
- **A follower reads usage from the instance it follows.** Under
  `MERIDIAN_FOLLOW_ACTIVE`, unforced usage reads serve the followed
  instance's `/v1/usage/quota/all` figures (matched by profile id, polled every
  two minutes, marked `stale` after five, withdrawn after ten) and make no
  Anthropic call. Forced reads, and profiles the followed instance could not
  read, use this instance's own credentials; a forced read newer than the
  followed copy is not replaced by it.
- **Usage polling cooldown is per profile.** After the existing token-refresh
  retry, a final 429 cooldown has an effective floor of
  `min(15 min, rateLimitBackoffMs)` and an effective cap of
  `min(15 min, max(staleMaxMs, floor))` (so a configured floor above `staleMaxMs`
  still prevents poll storms, while 15 minutes bounds both); negative or
  non-finite `rateLimitBackoffMs` and `staleMaxMs` values fall back to their
  defaults (`60 s` and `15 min`), and an explicit `rateLimitBackoffMs: 0`
  disables unhinted backoff while still honoring positive `Retry-After` up to
  `cap`. A positive `Retry-After` sets the wait within `[floor, cap]` without
  jitter; without a usable hint, the wait grows exponentially with `+/-20%`
  jitter clamped to `[floor, cap]`. Escalation persists across hinted 429s and
  non-429 failures, and a successful read or profile reset clears it. The wait
  applies to uncached ordinary polls and forced reads (cache hits and followed
  reads make no upstream call and are not suppressed), even if the display
  snapshot expires during the wait.
- **OAuth usage request identity.** Usage, identity and reset requests send
  `User-Agent: claude-cli/<version> (external, cli)`, where `<version>` is the
  `@anthropic-ai/claude-code` package installed with Meridian
  (`bundledClaudeCodeVersion`), because Anthropic gates banked-reset
  eligibility by client version (`ineligible_reason: "cli_version"`) and the
  identity should match the client Meridian actually ships. Only when that
  package cannot be read does it fall back to a pinned `2.1.304`, the client
  the cedar_ember contract was read from; bump it with that contract. The usage
  GET adds only `?cedar_ember=1` (not Claude Code's `skip_spend=1`, which would
  drop `extra_usage`); it is on every usage read because all reads share one
  per-profile snapshot cache, and it only adds the `cedar_ember` block —
  windows and `extraUsage` parse identically with or without it. The identity
  and reset requests carry no query flags.
- **Extra Usage amounts are served in major units.** The usage endpoint's
  `extra_usage.monthly_limit` / `used_credits` are minor units (cents):
  claude.ai's admin API reports the same member's limit as
  `{amount_minor: 500, exponent: 2}` where this endpoint says `500`.
  `extraUsage.monthlyLimit` / `usedCredits` are divided by
  `10^decimal_places` (2 when absent) and carry that as `exponent`, whose
  presence tells a consumer the amounts are dollars; a followed instance or
  service without it still serves cents and is converted. Used may exceed the
  limit (a turn that starts under it can finish past it), and Anthropic clamps
  `utilization` at 100, so displays take the share from the amounts and show
  the overshoot.
- **Grant-selection fields are passed through, not computed.** `bankedResets`
  exposes the provider's `nextGrantId` (null unless it names a listed grant)
  and `ineligibleReason`, and per grant `startsAt`, `paused` and `usableNow`;
  malformed values become `null`. Meridian never picks a grant itself.

### Banked reset scope

- `kind: "full"` means the provider lists `seven_day` in `clears`. For example, `full-reset-2611` has `type: "weekly"` and clears `seven_day` and `seven_day_overage_included`. A Team grant with `type: "full"` also counts as full if it clears `seven_day`; the raw type does not determine scope.
- `kind: "fable"` identifies the known Fable launch grants (`launch-2610-fable`, `launch-2610-fable-6mo`, `launch-2610-fable-12mo`) when `clears` contains `seven_day_overage_included` and no other window except optional `five_hour`, and `gives_back_weekly` is not explicitly false. Personal grants have been observed clearing only the former; Team grants clear both. The observed grants have `type: "full"` and `gives_back_weekly: true`. Order and repeated window IDs do not affect classification or change the reported `clears`. Other grant IDs do not become Fable grants just because they share these windows and flags.
- If `clears` is absent or null, those exact IDs are a fallback when `gives_back_weekly` does not contradict the known scope. An explicit empty or different list, or an unreadable list, does not trigger that fallback. If no rule identifies the scope, `kind` is `"unknown"` and the provider's ID, type and label remain available.
- `providerType`, `clears`, `givesBackWeekly`, `description` and `percentUsed` preserve the corresponding readable provider metadata. `description` is the provider's `label`, not a scope rule. `percentUsed` keeps finite numeric values from 0 through 100 inclusive, including `seven_day_overage_included` and unfamiliar window IDs, without rescaling or coercing them. These fields do not change redemption eligibility; 0% does not override the provider's `usableNow` flag.

## API key & admin browser sessions

When `MERIDIAN_API_KEY` is configured:

- **Strict API boundary (`requireAuth` / `hasValidApiKey`):** `/v1/*` inference and operational routes (except the admin dashboard's `GET /v1/usage/quota/all` and `POST /v1/usage/quota/reset`), `/messages`, `/metrics`, `/design-login`, `/drain`, `/upstream-reachability`, `/auth/*`, `/antigravity/*`, and standalone Antigravity accept only a matching `x-api-key` or `Authorization: Bearer` header. Admin cookies are never accepted on these routes and never redirect to `/login`.
- **Admin UI & backing API boundary:** `/telemetry*`, `/profiles*`, `/plugins*`, `/settings*`, `/providers*`, `/build-status`, `GET /v1/usage/quota/all`, and `POST /v1/usage/quota/reset` accept either an explicit API-key header or a valid admin session cookie (`meridian_session`). If an explicit key header is supplied, it is authoritative; a wrong header is never rescued by a valid cookie.
- **Opaque revocable sessions (`createAdminSessionStore`):** Each server instance maintains a bounded (256-entry, oldest-evicted when full) in-memory map of SHA-256-hashed random 256-bit tokens bound with a per-process HMAC salt to the active `MERIDIAN_API_KEY`, with a server-enforced 30-day TTL. `POST /logout` revokes the presented session server-side, rotating `MERIDIAN_API_KEY` invalidates prior sessions, and server restart invalidates all prior sessions.
- **CSRF & transport security:** Every cookie-authenticated non-safe request (`POST`/`PUT`/`PATCH`/`DELETE`), as well as `POST /login` and `POST /logout`, must pass strict same-origin validation (`Sec-Fetch-Site === "same-origin"` when present, and matching `Origin` or `Referer`, rejecting cross-site, sibling-port/subdomain `same-site`, opaque `"null"`, or headerless requests with `403`). `Secure` is set when Node receives `https:` or when `Origin`/`Referer` shows a same-host `https:` public origin behind a TLS terminator (`Host` preserved); forwarding headers such as `X-Forwarded-Proto` are never consulted.
- **Safe redirect (`next`):** `/login` restricts `next` to single-leading-slash relative path+query strings, rejecting control characters, backslashes, `//` or dot-normalized protocol-relative paths, non-local origins, and `/login`, `/logout`, and their subpaths, falling back to `/profiles`.

## Known limitations

- A refresh token rotated by another process and given a new deadline in the
  same rotation reads as a new login found on disk. Rotations measured so
  far keep the deadline.
- A refresh Claude Code performs itself is not a Meridian renewal, so it
  never sets `lastRefreshAt`.
- Exhaustion and cooldown state is in memory; a restart forgets it.
- A twin benched by a shared-quota refusal and then signed in to another
  account with `claude login` stays benched until that reset, exactly as the
  refused profile itself would; a Meridian sign-in or `/auth/refresh` clears
  it.
- A twin whose access token was renewed after its account was last read is not
  recognized until that record is read again, which happens when something
  polls `/profiles/list` (any open Meridian page does). On an instance with no
  page open, the busy twin has usually renewed, so the request still tries it
  once and hears the same refusal, as it did before.
- **No failover after content streams.** A rate limit arriving after the first
  real SSE frame is relayed to the client instead of failing over —
  deliberately, so a stream the client is consuming is never yanked.
- A followed instance behind `MERIDIAN_API_KEY` always fails the follow poll
  (no credentials are sent) and the follower falls back to its local profile.
- Clients with no session identity bench `[1m]` profile-wide on a rate limit,
  because there is nothing narrower to scope it to.
