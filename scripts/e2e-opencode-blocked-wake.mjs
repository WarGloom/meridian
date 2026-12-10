#!/usr/bin/env bun
// Live gate for interrupted priority streams: a real OpenCode V2 client with the
// Meridian V2 plugin and OMO drops a streamed primary request mid-stream (a durable
// attempt blocker), then an OMO background task completes and wakes the session
// with no human message in between. The candidate must serve that wake (HTTP 200)
// on the same account; the base build answers 503 "Durable priority attempt state
// is unavailable". Run once per build with E2E_MERIDIAN_ROOT naming its checkout.
//
// Credentials: E2E_AUTH_FILE is a private mode-0600 {accessToken,expiresAt}
// snapshot with no refresh token (E2E.md "Client HTTP activity"). The proxy runs
// as a separate process with a private HOME, config, session store and telemetry,
// MERIDIAN_CREDENTIALS_READONLY=1 and two aliases for the same grant. Nothing here
// touches another Meridian instance or its state. Evidence holds no message text.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { observeChildClosure, stopAndJoinChild } from './lib/e2eProcessCustody.mjs'
import { streamResponse } from './lib-opencode-v2-evidence.mjs'

const preflightOnly = process.argv.includes('--preflight-only')
assert(preflightOnly || process.env.E2E_ALLOW_LIVE_MODEL === '1', 'Live generation requires explicit admission')
const repo = resolve(process.env.E2E_MERIDIAN_ROOT ?? '.')
const client = process.env.E2E_OPENCODE_BIN
const omo = process.env.E2E_OMO_PATH
const scrub = process.env.E2E_SCRUB_PATH
const authFile = process.env.E2E_AUTH_FILE
const label = process.env.E2E_LABEL ?? 'arm'
assert(client && omo && scrub && authFile, 'Set E2E_OPENCODE_BIN, E2E_OMO_PATH, E2E_SCRUB_PATH and E2E_AUTH_FILE')
assert.equal(statSync(authFile).mode & 0o077, 0, 'E2E_AUTH_FILE must be private')
const auth = JSON.parse(readFileSync(authFile, 'utf8'))
assert.deepEqual(Object.keys(auth).sort(), ['accessToken', 'expiresAt'], 'Use an access-only snapshot')
assert(auth.expiresAt > Date.now() + 20 * 60_000, 'Access snapshot expires too soon')
const model = 'claude-haiku-5-5'
const { verifyPriorityAttestation } = await import(join(repo, 'src/proxy/priorityAttestation.ts'))
const { computeMessageHashes } = await import(join(repo, 'src/proxy/session/lineage.ts'))

const root = resolve(process.env.E2E_WORK_DIR ?? join(repo, '..', `e2e-blocked-wake-${label}-${Date.now()}`))
const dirs = Object.fromEntries(['proxy-home', 'proxy-config', 'proxy-sessions', 'client-home', 'client-meridian',
  'opencode', 'project', 'config', 'data', 'cache', 'state', 'tmp'].map(name => [name, join(root, name)]))
mkdirSync(root, { mode: 0o700 })
for (const path of Object.values(dirs)) mkdirSync(path, { mode: 0o700 })
writeFileSync(join(dirs.project, 'README.md'), 'Blocked wake fixture project.\n')
writeFileSync(join(dirs['proxy-config'], 'plugins.json'), JSON.stringify({ plugins: [{ path: realpathSync(scrub), enabled: true }] }))
const attestationKey = randomBytes(32).toString('base64url')
const port = () => { const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') }); const p = s.port; s.stop(true); return p }
const proxyPort = port(), apiPort = port()
const proxyURL = `http://127.0.0.1:${proxyPort}`
const cleanEnv = { PATH: process.env.PATH, LANG: 'C.UTF-8', TMPDIR: dirs.tmp }
const children = []
const output = stream => { let text = ''; stream.setEncoding('utf8'); stream.on('data', chunk => { text += chunk }); return () => text }
const evidence = { label, startedAt: new Date().toISOString(), model, requests: [] }
const save = () => writeFileSync(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2))
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 16)
const { promise: childReleased, resolve: releaseChild } = Promise.withResolvers()
const { promise: visibleStream, resolve: streamVisible } = Promise.withResolvers()
let relay
let parentSession
let childSession
let armed = false
let admitted = false
let dropped

try {
  // 1. The build under test, isolated.
  const proxyEnv = { ...cleanEnv, HOME: dirs['proxy-home'],
    XDG_CONFIG_HOME: join(dirs['proxy-home'], '.config'), XDG_STATE_HOME: join(dirs['proxy-home'], '.local/state'),
    XDG_CACHE_HOME: join(dirs['proxy-home'], '.cache'), XDG_DATA_HOME: join(dirs['proxy-home'], '.local/share'),
    MERIDIAN_HOST: '127.0.0.1', MERIDIAN_PORT: String(proxyPort), MERIDIAN_CONFIG_DIR: dirs['proxy-config'],
    MERIDIAN_SESSION_DIR: dirs['proxy-sessions'], MERIDIAN_TELEMETRY_DB: join(dirs['proxy-config'], 'telemetry.db'),
    MERIDIAN_UPDATE_CHECK_PATH: join(dirs['proxy-config'], 'update-check.json'), MERIDIAN_NO_UPDATE_CHECK: '1',
    MERIDIAN_CREDENTIALS_READONLY: '1', MERIDIAN_PASSTHROUGH: 'true', MERIDIAN_BOOKKEEPING: 'sqlite',
    MERIDIAN_ROUTING: 'priority', MERIDIAN_PROFILE_ORDER: 'e2e-live,e2e-live-2', MERIDIAN_DEFAULT_PROFILE: 'e2e-live',
    // The durable priority path only runs when effectivePool.length > 1 (server.ts).
    // A second configured id reaches that gate. It reuses the same access-only
    // token, so no new credential is added; e2e-live stays first and healthy, so
    // the serving account never changes.
    MERIDIAN_PROFILES: JSON.stringify([
      { id: 'e2e-live', type: 'oauth-token', oauthToken: auth.accessToken },
      { id: 'e2e-live-2', type: 'oauth-token', oauthToken: auth.accessToken },
    ]),
    MERIDIAN_OPENCODE_ATTESTATION_KEY: attestationKey }
  const proxy = spawn('node', [join(repo, 'dist', 'cli.js')], { cwd: dirs['proxy-home'], env: proxyEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const proxyWitness = observeChildClosure(proxy)
  const proxyLog = output(proxy.stdout), proxyErr = output(proxy.stderr)
  children.push({ child: proxy, witness: proxyWitness, name: 'proxy', logs: () => proxyLog() + proxyErr() })
  let health
  for (let attempt = 0; attempt < 120 && !health; attempt++) {
    try { const response = await fetch(`${proxyURL}/health`); if (response.ok) health = await response.json() } catch {}
    if (!health) await Bun.sleep(500)
  }
  assert(health, 'Proxy did not become ready')
  {
    const profiles = await (await fetch(`${proxyURL}/profiles/list`)).json()
    const plugins = await (await fetch(`${proxyURL}/plugins/list`)).json()
    evidence.proxy = { health: { version: health.version, build: health.build?.sha, dirty: health.build?.dirty },
      profiles: profiles.profiles?.map(profile => ({ id: profile.id, type: profile.type })), activeProfile: profiles.activeProfile,
      scrub: plugins.plugins?.map(plugin => ({ name: plugin.name, status: plugin.status, version: plugin.version })) }
  }

  // 2. A relay that records sanitized request metadata and drops one stream.
  relay = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
    const url = new URL(request.url)
    const forwardedHeaders = new Headers(request.headers)
    const body = request.method === 'GET' ? undefined : await request.arrayBuffer()
    let row
    if (url.pathname === '/v1/messages' && body) {
      if (preflightOnly || !admitted || evidence.requests.length >= 16) return new Response(null, { status: 429, headers: { 'x-should-retry': 'false' } })
      const requestId = randomUUID()
      forwardedHeaders.set('x-request-id', requestId)
      const parsed = JSON.parse(new TextDecoder().decode(body))
      if (parsed.model !== model) return new Response(null, { status: 400, headers: { 'x-should-retry': 'false' } })
      const messages = Array.isArray(parsed.messages) ? parsed.messages : []
      const session = request.headers.get('x-opencode-session')
      const tokenHeader = request.headers.get('x-meridian-opencode-turn')
      const token = verifyPriorityAttestation(tokenHeader ?? undefined, Buffer.from(attestationKey, 'base64url'))
      row = { index: evidence.requests.length, requestId, at: new Date().toISOString(), model: parsed.model, stream: parsed.stream === true,
        session, agent: request.headers.get('x-opencode-agent-name'), mode: request.headers.get('x-opencode-agent-mode'),
        attestationPresent: tokenHeader !== null, attested: !!token && token.sessionId === session,
        turnDigest: token ? digest(token.turnId) : null, messageCount: messages.length,
        messageHashes: computeMessageHashes(messages) }
      evidence.requests.push(row)
      save()
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(180_000)])
    try {
      if (row?.mode === 'subagent' && row.agent === 'explore' && !childSession) {
        assert(row.session, 'Explore request must carry its session ID')
        childSession = row.session
        evidence.childHeld = row.index
        save()
        await childReleased
        signal.throwIfAborted()
      }
      const upstream = await fetch(proxyURL + url.pathname + url.search, { method: request.method, headers: forwardedHeaders, signal, redirect: 'error',
        ...(body === undefined ? {} : { body }) })
      if (!row) return upstream
      row.status = upstream.status
      row.shouldRetry = upstream.headers.get('x-should-retry')
      const target = armed && !dropped && row.session === parentSession && row.mode === 'primary' && row.attested && row.stream && row.status === 200
      if (!target) {
        const text = await upstream.text()
        row.completedStream = text.includes('event: message_stop')
        const diagnostics = ['Durable priority attempt state is unavailable', 'Extra usage', 'extra usage']
        row.error = diagnostics.find(diagnostic => text.includes(diagnostic)) ?? null
        row.streamError = text.includes('event: error')
        save()
        return new Response(text, { status: upstream.status, headers: upstream.headers })
      }
      const controller = new AbortController()
      const decoder = new TextDecoder()
      let tail = ''
      const forwarded = streamResponse(upstream, controller, { signal: AbortSignal.any([signal, controller.signal]), onChunk: chunk => {
        const text = tail + decoder.decode(chunk, { stream: true })
        if (!dropped && text.includes('"text_delta"') && !text.includes('event: message_stop')) {
          dropped = { request: row.index, textDeltaObserved: true }
          streamVisible(row)
          save()
        }
        tail = text.slice(-20)
      } })
      save()
      return forwarded.response
    } catch (error) {
      if (row) row.transportError = error instanceof Error ? error.name : 'UnknownError'
      save()
      return new Response('Test relay transport failed', { status: 502 })
    }
  } })
  const relayURL = `http://127.0.0.1:${relay.port}`

  // 3. Client: disposable roots, the build's V2 plugin via its setup code, OMO.
  const plugin = join(repo, 'dist', 'meridian-v2')
  const clientEnv = { ...cleanEnv, HOME: dirs['client-home'], XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache, XDG_STATE_HOME: dirs.state, OPENCODE_CONFIG_DIR: dirs.opencode, OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_PASSWORD: 'local-e2e', MERIDIAN_CONFIG_DIR: dirs['client-meridian'], MERIDIAN_OPENCODE_ATTESTATION_KEY: attestationKey,
    PWD: dirs.project, INIT_CWD: dirs.project }
  const version = spawnSync(client, ['--version'], { env: clientEnv, encoding: 'utf8' }).stdout.trim()
  mkdirSync(join(dirs['client-home'], '.omo'), { recursive: true })
  writeFileSync(join(dirs['client-home'], '.omo', 'omo.jsonc'), JSON.stringify({ '[opencode]': { telemetry: false, model_fallback: false,
    runtime_fallback: { enabled: false }, agents: { explore: { models: [{ model: `anthropic/${model}` }] } } } }, null, 2))
  writeFileSync(join(dirs.opencode, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json',
    model: `anthropic/${model}`, plugins: [`file://${omo}`],
    providers: { anthropic: { settings: { apiKey: 'local-e2e', baseURL: `${relayURL}/v1` } } } }, null, 2))
  const setupCli = spawnSync('node', [join(repo, 'dist', 'cli.js'), 'setup', '--v2', '--opencode-bin', client], { cwd: dirs.project, env: clientEnv, encoding: 'utf8' })
  evidence.client = { version, setupExit: setupCli.status }
  assert.equal(setupCli.status, 0, setupCli.stderr.trim())
  const configured = JSON.parse(readFileSync(join(dirs.opencode, 'opencode.json'), 'utf8'))
  evidence.client.setup = { plugins: configured.plugins, baseURL: configured.providers.anthropic.settings.baseURL }
  assert.equal(configured.providers.anthropic.settings.baseURL, relayURL + '/v1')
  assert.equal(configured.plugins.filter(entry => String(entry).includes('meridian-v2')).length, 1, 'Exactly one Meridian V2 plugin entry')

  const server = spawn(client, ['serve', '--hostname', '127.0.0.1', '--port', String(apiPort)], { cwd: dirs.project, env: clientEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const serverWitness = observeChildClosure(server)
  const serverOut = output(server.stdout), serverErr = output(server.stderr)
  children.push({ child: server, witness: serverWitness, name: 'opencode', logs: () => serverOut() + serverErr() })
  const base = `http://127.0.0.1:${apiPort}`
  const headers = { authorization: `Basic ${Buffer.from('opencode:local-e2e').toString('base64')}`, 'content-type': 'application/json' }
  const api = async path => (await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(20_000) })).json()
  for (let attempt = 0; attempt < 300; attempt++) {
    try { if ((await fetch(`${base}/api/info`, { headers, signal: AbortSignal.timeout(1000) })).ok) break } catch {}
    await Bun.sleep(200)
  }
  const query = `?directory=${encodeURIComponent(dirs.project)}`
  let loaded = []
  for (let attempt = 0; attempt < 300 && loaded.length < 2; attempt++) {
    const list = await api(`/api/plugin${query}`)
    loaded = list.data.filter(entry => entry.source.type !== 'builtin').map(entry => ({ id: entry.id, status: entry.state.status, path: entry.source.path }))
    if (loaded.length < 2) await Bun.sleep(200)
  }
  evidence.client.loadedPlugins = loaded
  const meridian = loaded.filter(entry => entry.id === 'meridian')
  assert.equal(meridian.length, 1, `Exactly one Meridian plugin must load: ${JSON.stringify(loaded)}`)
  assert.equal(meridian[0].status, 'active')
  assert.equal(realpathSync(meridian[0].path), realpathSync(plugin))
  const loadedOmo = loaded.find(entry => entry.id === 'oh-my-openagent')
  assert.equal(loadedOmo?.status, 'active', 'OMO must be active')
  assert.equal(realpathSync(loadedOmo.path), realpathSync(omo))
  assert.deepEqual(evidence.proxy.profiles?.map(profile => profile.id).sort(), ['e2e-live', 'e2e-live-2'])
  assert(evidence.proxy.scrub?.some(plugin => plugin.name === 'opencode-scrub' && plugin.status === 'active'), 'OpenCode server scrub must be active')
  const agents = await api(`/api/agent${query}`)
  evidence.client.agents = agents.data?.map(agent => agent.name ?? agent.id)
  save()

  if (!preflightOnly) {
  admitted = true
  // 4. Two human turns: the first launches a background explore task, the second
  // streams a long answer and is the one the client drops.
  const launchPrompt = 'Call the background task tool exactly once. In this session it is named "task" or "call_omo_agent" ' +
    '(use whichever is advertised; ToolSearch for "task" and "agent" if needed) with run_in_background true and, if it accepts one, ' +
    'subagent_type "explore", description "fixture probe" and prompt "Use the glob tool to list the files here, then read README.md and reply with its first line.". ' +
    'If no background task tool exists, reply with exactly NO_BACKGROUND_TOOL. Otherwise reply with exactly LAUNCHED after the call returns.'
  const answerPrompt = 'Write a numbered list of 40 one-sentence facts about the ocean. Do not call any tools.'
  const startTurn = (prompt, sessionID) => {
    const run = spawn(client, ['run', '--server', base, '--auto', '--format', 'json', '--model', `anthropic/${model}`, ...(sessionID ? ['--session', sessionID] : []), prompt],
      { cwd: dirs.project, env: clientEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    const witness = observeChildClosure(run)
    const out = output(run.stdout)
    run.stderr.resume()
    children.push({ child: run, witness, name: sessionID ? 'answer-client' : 'launch-client' })
    return { witness, observed() {
      const events = out().split('\n').filter(line => line.startsWith('{')).flatMap(line => {
        try { return [JSON.parse(line)] } catch (error) { if (error instanceof SyntaxError) return []; throw error }
      })
      return { exitCode: witness.state.exitCode, sessionID: events.find(event => event.sessionID)?.sessionID,
        eventTypes: [...new Set(events.map(event => event.type))] }
    } }
  }
  // The launch CLI owns the background-wait lifecycle. Do not terminate it to
  // get the parent ID: its shutdown cancels the very child that must wake it.
  const launch = startTurn(launchPrompt)
  for (let waited = 0; waited < 120; waited++) {
    evidence.launch = launch.observed()
    if (childSession && evidence.launch.eventTypes.includes('background_wait')) break
    if (launch.witness.state.joined) break
    await Bun.sleep(500)
  }
  parentSession = evidence.launch.sessionID
  assert(/^ses_[A-Za-z0-9_-]+$/.test(parentSession ?? ''), 'No valid parent session was created')
  assert(evidence.launch.eventTypes.includes('background_wait'), 'Launch did not reach the background wait')
  assert(childSession && childSession !== parentSession, 'No separate Explore session reached the relay')
  evidence.parentBeforeAnswer = evidence.requests.filter(row => row.session === parentSession).length

  armed = true
  const answer = startTurn(answerPrompt, parentSession)
  const blocked = await Promise.race([visibleStream, answer.witness.joined.then(() => null), Bun.sleep(60_000).then(() => null)])
  assert(blocked, 'The answer did not reach an attested primary text stream')
  assert(evidence.requests[evidence.childHeld].status === undefined, 'Child completed before interruption')
  const interrupted = await fetch(`${base}/api/session/${parentSession}/interrupt${query}`, { method: 'POST', headers, signal: AbortSignal.timeout(15_000) })
  const interrupt = await interrupted.json()
  evidence.drop = { ...dropped, interruptStatus: interrupted.status, interrupted: interrupt.interrupted }
  save()
  assert(interrupted.ok && interrupt.interrupted === true, 'OpenCode did not interrupt its active stream')
  await Promise.race([answer.witness.joined, Bun.sleep(10_000)])
  evidence.run = answer.observed()
  assert.equal(evidence.run.sessionID, parentSession, 'The answer turn did not continue the parent session')

  const routeKey = 'opencode:' + parentSession
  const db = join(dirs['proxy-sessions'], 'session-bookkeeping.sqlite')
  const readDurable = () => {
    const res = spawnSync('sqlite3', ['-readonly', '-json', db,
      'SELECT a.profile_id, t.blocked, t.blocked_turn_issued_at IS NOT NULL AS blocked_turn, t.owner_token IS NOT NULL AS owner FROM priority_assignments a LEFT JOIN priority_attempts t USING(route_key) WHERE a.route_key=?1',
      '-cmd', `.parameter set ?1 ${routeKey}`], { env: cleanEnv, encoding: 'utf8' })
    assert.equal(res.status, 0, 'Could not read isolated durable state')
    return res.stdout.trim() ? JSON.parse(res.stdout) : []
  }
  for (let waited = 0; waited < 30; waited++) {
    evidence.durablePreWake = readDurable()
    if (evidence.durablePreWake.some(row => row.blocked === 1 && row.owner === 0)) break
    await Bun.sleep(500)
  }
  save()
  assert.deepEqual(evidence.durablePreWake, [{ profile_id: 'e2e-live', blocked: 1, blocked_turn: 1, owner: 0 }], 'Expected the settled exposed attempt on the first profile')
  assert(!evidence.requests.some(row => row.index > blocked.index && row.session === parentSession), 'Parent retried before the child was released')

  evidence.childReleasedAt = new Date().toISOString()
  releaseChild()
  let wake
  for (let waited = 0; waited < 180 && !wake; waited++) {
    wake = evidence.requests.find(row => row.index > blocked.index && row.session === parentSession && row.mode === 'primary' && row.completedStream !== undefined)
    if (!wake) await Bun.sleep(1000)
  }
  const comparison = wake ? {
    blockedCount: blocked.messageCount, wakeCount: wake.messageCount,
    firstMismatch: blocked.messageHashes.findIndex((hash, index) => wake.messageHashes[index] !== hash),
    wakeExtendsBlocked: wake.messageCount > blocked.messageCount && blocked.messageHashes.every((hash, index) => wake.messageHashes[index] === hash),
  } : null
  evidence.wake = wake ? { request: wake.index, status: wake.status, shouldRetry: wake.shouldRetry, attested: wake.attested,
    attestationPresent: wake.attestationPresent, error: wake.error, completedStream: wake.completedStream, comparison } : null
  const profileFor = row => {
    const prefix = '[PROXY] ' + row.requestId + ' adapter=opencode '
    const line = (proxyLog() + proxyErr()).split('\n').find(line => line.includes(prefix))
    return line?.match(/ profile=(e2e-live(?:-2)?)(?:[( ]|$)/)?.[1] ?? null
  }
  evidence.drop.profile = profileFor(blocked)
  if (wake) evidence.wake.profile = profileFor(wake)
  evidence.durableAfterWake = readDurable()
  evidence.finishedAt = new Date().toISOString()
  save()
  assert(wake, 'No parent request followed the background release')
  assert.equal(wake.attestationPresent, false, 'The wake must not carry attestation')
  const expected = label === 'base' ? 503 : 200
  assert.equal(wake.status, expected, 'Unexpected wake HTTP status')
  assert.equal(evidence.drop.profile, 'e2e-live', 'Dropped response did not dispatch on the first profile')
  if (expected === 200) {
    assert(wake.completedStream && !wake.streamError, 'Wake did not complete the model stream')
    assert.equal(evidence.wake.profile, evidence.drop.profile, 'Wake must dispatch on the blocked attempt profile')
  }
  else assert.equal(wake.error, 'Durable priority attempt state is unavailable')
  }
} finally {
  relay?.stop(true)
  releaseChild()
  evidence.cleanup = await Promise.all(children.reverse().map(async ({ child, witness, name }) => ({ name, ...await stopAndJoinChild(child, witness, { graceMs: 5000, forceMs: 3000 }) })))
  save()
  assert(evidence.cleanup.every(receipt => receipt.joined), 'An owned subprocess did not close')
}
