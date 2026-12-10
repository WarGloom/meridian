# OpenCode wake after an interrupted priority stream (A-G1)

**Verified on 2026-12-10:** the candidate completed the unattested wake on the
retained profile. The base rejected the same flow with HTTP 503 before account
execution. No Meridian runtime source changed during this verification.

## Live before and after

Both arms used Linux x86_64, Node 24.16.0, Bun 1.4.4, OpenCode V2 2.4.3,
OMO `65bf82a1da`, and the OpenCode server scrub 0.3.0. The Meridian builds
shared installed Agent SDK 0.2.141 and Claude Code package 2.1.322. The client
requested `claude-haiku-5-5` for all seven requests in each arm. The isolated
OpenCode database also recorded that model for all assistant rows. These are
client HTTP request counts, not counts of internal SDK attempts.

| Verified observation | Base `22074f0c` | Candidate `f5a2eab5` |
| --- | --- | --- |
| `/health` build commit; build marked dirty | `22074f0c00276d413f92c1e9f8e1f9b29cbc5e55`; yes | `f5a2eab555d65b19db90ac0fa16006cffd5cc737`; yes |
| Build's `setup --v2`; its `dist/meridian-v2`, OMO and scrub active | Exit 0; yes | Exit 0; yes |
| Interrupted primary stream, request index 4 (zero-based) | HTTP 200, text delta before interrupt, valid attestation, `e2e-live` | HTTP 200, text delta before interrupt, valid attestation, `e2e-live` |
| OpenCode interrupt | HTTP 200, `interrupted: true` | HTTP 200, `interrupted: true` |
| Durable route and attempt **before** child release | `e2e-live`, `blocked=1`, `blocked_turn=1`, `owner=0` | `e2e-live`, `blocked=1`, `blocked_turn=1`, `owner=0` |
| Child result and parent input | Explore `succeeded`; parent synthetic subagent notice `completed`; exactly two human messages before it | Same |
| First subsequent primary request, index 6 | No attestation header; HTTP 503: `Durable priority attempt state is unavailable`; no profile dispatch | No attestation header; HTTP 200 through `message_stop`, no SSE error; `e2e-live` |
| Hash comparison within the arm | 6 → 7 messages; all 6 original hashes match in order | 6 → 7 messages; all 6 original hashes match in order |
| Durable state after the wake | Same route and settled blocker | Same route and settled blocker |
| Relay HTTP statuses, in arrival order | `200, 200, 200, 200, 200, 200, 503` | `200, 200, 200, 200, 200, 200, 200` |
| Harness and process custody | Exit 0 for expected 503; all four subprocesses and both pipes per subprocess joined | Exit 0 for completed 200; same custody result |

`blocked_turn` means a blocked human turn timestamp exists; `owner=0` means
no live attempt token remains. SQLite supplied both values. Meridian's
request log supplied the serving profile, correlated by request ID. The
two profile IDs shared one access-only grant, so the run tests affinity to
a retained routing profile, not failover between distinct credentials.
The candidate result does not establish recovery after a Meridian restart.

The initial candidate run interrupted an attested 200 stream and recorded the
same settled blocker, but captured no completion wake. The launch CLI timed
out while the fixture held its child. OpenCode recorded a cancelled child
notice before the second human message. The harness now waits for the launch
CLI's `background_wait` event and reads the session ID without terminating that CLI.
It holds the child's request at the relay until the parent blocker settles.
The three live runs were initial candidate, base, then corrected candidate.
The initial candidate observed five relay requests, four Meridian 200 responses,
and one held child request that did not reach Meridian. It is not an A-G1 pass.

## Reproduction

Use [`scripts/e2e-opencode-blocked-wake.mjs`](../../../scripts/e2e-opencode-blocked-wake.mjs)
from the candidate checkout for both arms. Use prebuilt Meridian checkouts,
absolute paths, and a qualified OpenCode 2.4.3 binary. The tested local client
build was `0e8b99c6c7` (binary SHA-256
`8abcc05fd5541e07023e74ce798797f7d296830dedd1dddd309ba92a11b2fcd1`).
Both build setup commands reject OpenCode 2.4.5; do not bypass setup.

Provide the access-only snapshot described in [Client HTTP activity](../../../E2E.md#client-http-activity-1190).
Use only the approved account. Do not include a refresh token or use a live
configuration or database as a test root. The output directory must not exist.
Use `--preflight-only` to check the profile pool, plugin setup, and active plugins
without inference. Run the candidate first, then the base. Set
`E2E_LABEL=base` for the base, which changes the expected wake status to 503.

```sh
E2E_MERIDIAN_ROOT=/path/to/tested-meridian-build \
E2E_LABEL=candidate \
E2E_WORK_DIR=/path/to/private/new-output-directory \
E2E_OPENCODE_BIN=/path/to/qualified/opencode \
E2E_OMO_PATH=/path/to/built/oh-my-openagent \
E2E_SCRUB_PATH=/path/to/installed/opencode-scrub/dist/index.js \
E2E_AUTH_FILE=/path/to/private/access-only.json \
E2E_ALLOW_LIVE_MODEL=1 \
timeout 540 bun scripts/e2e-opencode-blocked-wake.mjs
```

For the independent wake-source witness, use the run's private
`data/opencode/opencode-local.db`. This query returns only lifecycle metadata.
Expect one synthetic row with `subagent`, `explore`, `completed`, two prior
human messages, and `completed_child=1`:

```sql
SELECT json_extract(m.data, '$.metadata.source') AS source,
       json_extract(m.data, '$.metadata.agent') AS agent,
       json_extract(m.data, '$.metadata.state') AS state,
       (SELECT count(*) FROM session_message h
        WHERE h.session_id = m.session_id AND h.type = 'user'
          AND h.seq < m.seq) AS human_messages,
       EXISTS(SELECT 1 FROM session_v2 c
              WHERE c.id = json_extract(m.data, '$.metadata.childID')
                AND c.parent_id = m.session_id AND c.idle_outcome = 'succeeded'
                AND c.time_idle <= m.time_created) AS completed_child
FROM session_message m WHERE m.type = 'synthetic';
```

No harness processes remained after the runs. The two managed services were
not used. Keep the private databases, logs, and credentials out of Git.
