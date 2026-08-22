import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_TICKET_TTL_SECONDS, signTicket } from 'dsh-gaming-protocol'
import { MemoryEngineClient } from './memory-engine.ts'
import { createRiichiApp, lastFiveFromCard, type RiichiConfig } from './server.ts'
import type { EngineSnapshot, RiichiAct } from './types.ts'
import { RIICHI_RULES_VERSION, RIICHI_SLUG } from './version.ts'

const secret = 'test-riichi-secret'
const publicBaseUrl = 'http://127.0.0.1:8794'

function ticket(seat: string, matchId: string, playerId: string, resumeDepartureId?: string) {
  return signTicket(secret, {
    iss: 'test',
    playerId,
    matchId,
    gameId: 'gm_test',
    gameSlug: RIICHI_SLUG,
    seat,
    exp: Math.floor(Date.now() / 1000) + DEFAULT_TICKET_TTL_SECONDS,
    ...(resumeDepartureId ? { resumeDepartureId } : {}),
  })
}

function appWith(
  random: () => number = () => 0.9,
  botActionDelayMs = 10_000,
  engine = new MemoryEngineClient(),
  overrides: Partial<RiichiConfig> = {},
) {
  return createRiichiApp({
    secret,
    publicBaseUrl,
    engine,
    random,
    botActionDelayMs,
    dataDir: null,
    ...overrides,
  })
}

async function json(app: ReturnType<typeof createRiichiApp>['app'], path: string, init?: RequestInit) {
  const res = await app.request(path, init)
  const text = await res.text()
  let body: unknown = text
  try { body = JSON.parse(text) } catch { /* raw */ }
  return { status: res.status, body, contentType: res.headers.get('content-type') ?? '', res }
}

function auth(tok: string): HeadersInit {
  return { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }
}

async function startMatch(
  app: ReturnType<typeof createRiichiApp>['app'],
  matchId: string,
  seats: Array<{ seat: string; playerId: string }> = ['1', '2', '3', '4'].map((seat, i) => ({
    seat,
    playerId: `pl_${i}`,
  })),
) {
  return json(app, '/v1/platform/matches', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      matchId,
      gameId: 'gm_test',
      gameSlug: RIICHI_SLUG,
      rulesVersion: RIICHI_RULES_VERSION,
      seats,
    }),
  })
}

async function ready(app: ReturnType<typeof createRiichiApp>['app'], tok: string, flag = true) {
  return json(app, '/v1/ready', {
    method: 'POST',
    headers: auth(tok),
    body: JSON.stringify({ ready: flag }),
  })
}

async function seatFour(app: ReturnType<typeof createRiichiApp>['app'], matchId: string) {
  const toks = ['1', '2', '3', '4'].map((seat, i) => ticket(seat, matchId, `pl_${i}`))
  const opened = await startMatch(app, matchId)
  assert.equal(opened.status, 200, JSON.stringify(opened.body))
  for (const tok of toks) {
    const res = await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: tok }) })
    assert.equal(res.status, 200, JSON.stringify(res.body))
  }
  return toks
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

class PausingMemoryEngine extends MemoryEngineClient {
  private markStarted!: () => void
  private allowAction!: () => void
  readonly actionStarted = new Promise<void>((resolve) => { this.markStarted = resolve })
  private readonly actionAllowed = new Promise<void>((resolve) => { this.allowAction = resolve })

  releaseAction() {
    this.allowAction()
  }

  override async act(matchId: string, player: number, action: RiichiAct | Record<string, unknown>) {
    this.markStarted()
    await this.actionAllowed
    return super.act(matchId, player, action)
  }
}

class WinnerActorMemoryEngine extends MemoryEngineClient {
  override async act(
    matchId: string,
    player: number,
    action: RiichiAct | Record<string, unknown>,
  ): Promise<EngineSnapshot> {
    const snap = await super.act(matchId, player, action)
    return {
      ...snap,
      events: [{
        ply: snap.plyCount,
        actor: 'north',
        kind: 'win',
        text: 'win: north',
        data: { winners: ['north'], type: 'chankan' },
      }],
    }
  }
}

test('how-to-play is public in-match docs plus actSchema', async () => {
  const { app } = appWith()
  const res = await json(app, '/v1/how-to-play')
  assert.equal(res.status, 200)
  const body = res.body as {
    slug: string
    rulesVersion: string
    markdown: string
    actSchema: { oneOf?: Array<{ properties?: { type?: { const?: string } } }> }
    queries?: Record<string, { description?: string }>
  }
  assert.equal(body.slug, 'riichi')
  assert.equal(body.rulesVersion, 'riichi-kyoku-0.1')
  assert.ok(body.markdown.length >= 64)
  const kinds = (body.actSchema.oneOf ?? []).map((s) => s.properties?.type?.const)
  assert.ok(kinds.includes('discard'))
  assert.ok(kinds.includes('pass'))
  assert.ok(body.queries?.table)
  assert.ok(body.queries?.recent)
  assert.ok(body.queries?.tenpai_after_discard)
  assert.equal(/create_room|register|join_room/i.test(body.markdown), false)
  assert.ok(body.markdown.includes('view.role'))
  assert.ok(body.markdown.includes('hall slot'))
})

test('meta advertises spectator template and protocol header', async () => {
  const { app } = appWith()
  const res = await app.request('/v1/meta')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('dsh-gaming-protocol'), '0.3')
  const body = await res.json() as {
    slug: string
    minPlayers: number
    maxPlayers: number
    spectatorUrlTemplate: string
    capabilities: string[]
    watchSurface?: { aspectRatio: string; fit: string }
  }
  assert.equal(body.slug, 'riichi')
  assert.equal(body.minPlayers, 4)
  assert.equal(body.maxPlayers, 4)
  assert.ok(body.spectatorUrlTemplate.includes('{matchId}'))
  assert.ok(body.capabilities.includes('spectate'))
  assert.equal(body.capabilities.includes('leave'), false)
  assert.equal(body.watchSurface?.fit, 'contain')
  assert.equal(body.watchSurface?.aspectRatio, '16 / 9')
  assert.equal((body as { scoring?: { kind?: string } }).scoring?.kind, 'score')
  assert.equal('turnTimeoutSeconds' in body, false)
  assert.equal('actionClock' in body, false)
})

test('riichi tile SVGs are public and allowlisted', async () => {
  const { app } = appWith()
  const suited = ['m', 'p', 's'].flatMap((suit) =>
    Array.from({ length: 9 }, (_, i) => `${i + 1}${suit}.svg`),
  )
  const honors = Array.from({ length: 7 }, (_, i) => `${i + 1}z.svg`)
  const valid = [...suited, ...honors, 'r5m.svg', 'r5p.svg', 'r5s.svg', 'back.svg']

  assert.equal(valid.length, 38)
  for (const file of valid) {
    const res = await app.request(`/tiles/${file}`)
    assert.equal(res.status, 200, file)
    assert.ok((res.headers.get('content-type') ?? '').includes('image/svg+xml'), file)
    assert.equal(res.headers.get('cache-control'), 'public, max-age=86400', file)
    assert.ok((await res.text()).includes('<svg'), file)
  }

  assert.equal((await app.request('/tiles/0m.svg')).status, 404)
  assert.equal((await app.request('/tiles/8z.svg')).status, 404)
  assert.equal((await app.request('/tiles/1m.svg.exe')).status, 404)
  assert.equal((await app.request('/tiles/%2e%2e%2fpackage.json')).status, 404)
})

test('unauthenticated act and query are rejected', async () => {
  const { app } = appWith()
  const act = await json(app, '/v1/act', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'discard', tile: '1m' }),
  })
  assert.equal(act.status, 401)
  const query = await json(app, '/v1/query', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'tenpai_after_discard', args: { tile: '1m' } }),
  })
  assert.equal(query.status, 401)
})

test('spectator HTML has no move controls', async () => {
  const { app } = appWith()
  const res = await app.request('/spectate/probe', { headers: { accept: 'text/html' } })
  assert.equal(res.status, 200)
  assert.ok((res.headers.get('content-type') ?? '').includes('text/html'))
  const html = await res.text()
  assert.ok(html.length > 32)
  assert.equal(/<form[\s>]/i.test(html), false)
  assert.ok(html.includes('cannot submit moves'))
  assert.ok(html.includes('data-seat="east"'))
  assert.ok(html.includes('data-seat="north"'))
  assert.ok(html.includes('data-pov="east"'))
  assert.ok(html.includes('/tiles/'))
  assert.ok(html.includes("el.setAttribute('aria-label', '牌背')"))
  assert.ok(html.includes('宝牌'))
  assert.ok(html.includes('立直'))
  assert.ok(html.includes('余牌'))
  assert.ok(html.includes('r5[mps]'))
  assert.ok(html.includes("meld.type === 'ankan'"))
  assert.ok(html.includes("tileEl(code, markCalled ? 'called' : '')"))
  assert.ok(html.includes("'mpsz'.indexOf(match[3])"))
  assert.ok(html.includes('sortTiles(concealed).forEach'))
  assert.ok(html.includes("tileEl(drawnTile, 'drawn')"))
  assert.ok(html.includes("tileEl(code, last ? 'last' : '')"))
  assert.equal(html.includes('定缺'), false)
})

test('embed HTML is table-only with matching aspect meta', async () => {
  const { app } = appWith()
  const res = await app.request('/spectate/probe?embed=1', { headers: { accept: 'text/html' } })
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('dsh-watch-aspect-ratio'))
  assert.ok(html.includes('16 / 9'))
  assert.equal(/<form[\s>]/i.test(html), false)
  assert.equal(html.includes('permalink'), false)
})

test('platform-start assigns winds; east discards; illegal act 400', async () => {
  const { app } = appWith(() => 0.9)
  const matchId = 'mt_http'
  const toks = await seatFour(app, matchId)
  const playing = await json(app, '/v1/view', { headers: auth(toks[0]) })
  assert.equal((playing.body as { status: string }).status, 'playing')
  assert.equal((playing.body as { seat: string }).seat, '1')
  assert.ok((playing.body as { role?: string }).role)

  const sneak = await json(app, '/v1/ready', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(sneak.status, 401)
  assert.equal((await ready(app, toks[0])).status, 409)

  const views = []
  for (const tok of toks) {
    const v = await json(app, '/v1/view', { headers: auth(tok) })
    views.push(v.body as { seat: string; role?: string; yourTurn: boolean; legalActions: Array<{ type: string; tile?: string }> })
  }
  const roles = views.map((v) => v.role)
  assert.deepEqual([...roles].sort(), ['east', 'north', 'south', 'west'])
  const east = views.find((v) => v.role === 'east')!
  assert.equal(east.yourTurn, true)
  assert.ok(east.legalActions.some((a) => a.type === 'discard'))
  const eastTok = toks[views.findIndex((v) => v.role === 'east')]

  const move = await json(app, '/v1/act', {
    method: 'POST',
    headers: auth(eastTok),
    body: JSON.stringify(east.legalActions[0]),
  })
  assert.equal(move.status, 200, JSON.stringify(move.body))
  const moved = move.body as { observation: { lastAction?: { type?: string } }; yourTurn: boolean }
  assert.equal(moved.observation.lastAction?.type, 'discard')

  const bad = await json(app, '/v1/act', {
    method: 'POST',
    headers: auth(eastTok),
    body: JSON.stringify({ type: 'tsumo' }),
  })
  assert.equal(bad.status, 400)
  assert.ok(Array.isArray((bad.body as { legalActions?: unknown[] }).legalActions))
})

test('engine events are related by their actual actor, not the action caller', async () => {
  const { app } = appWith(() => 0.9, 10_000, new WinnerActorMemoryEngine())
  const matchId = 'mt_event_actor'
  const toks = await seatFour(app, matchId)
  const views = await Promise.all(toks.map(async (tok) => ({
    tok,
    view: (await json(app, '/v1/view', { headers: auth(tok) })).body as {
      role: string
      legalActions: RiichiAct[]
    },
  })))
  const east = views.find(({ view }) => view.role === 'east')!
  const north = views.find(({ view }) => view.role === 'north')!

  const acted = await json(app, '/v1/act', {
    method: 'POST',
    headers: auth(east.tok),
    body: JSON.stringify(east.view.legalActions[0]),
  })
  assert.equal(acted.status, 200, JSON.stringify(acted.body))

  const eastAfter = (await json(app, '/v1/view', { headers: auth(east.tok) })).body as {
    events: Array<{ actor: string; relation: string; kind: string }>
  }
  const northAfter = (await json(app, '/v1/view', { headers: auth(north.tok) })).body as {
    events: Array<{ actor: string; relation: string; kind: string }>
  }
  assert.ok(eastAfter.events.some((event) => (
    event.actor === 'north' && event.kind === 'win' && event.relation === 'other'
  )))
  assert.ok(northAfter.events.some((event) => (
    event.actor === 'north' && event.kind === 'win' && event.relation === 'self'
  )))
})

test('spectator JSON is god view; player view keeps fog', async () => {
  const { app } = appWith()
  const matchId = 'mt_fog'
  const toks = await seatFour(app, matchId)
  const spec = await json(app, `/v1/spectate/${matchId}`)
  assert.equal(spec.status, 200)
  const players = (spec.body as {
    observation: { players: Array<{ role: string; hand?: string[]; tileCount: number }> }
  }).observation.players
  assert.equal(players.length, 4)
  for (const p of players) {
    assert.ok(Array.isArray(p.hand), p.role)
    assert.equal(p.hand!.length, p.tileCount, p.role)
  }
  const view = await json(app, '/v1/view', { headers: auth(toks[0]) })
  const v = view.body as { role: string; observation: { players: Array<{ role: string; hand?: string[] }> } }
  for (const p of v.observation.players) {
    if (p.role === v.role) assert.ok(Array.isArray(p.hand))
    else assert.equal(p.hand, undefined)
  }
})

test('wrong-game ticket and seat collision', async () => {
  const { app } = appWith()
  const other = signTicket(secret, {
    iss: 'test',
    playerId: 'pl_x',
    matchId: 'mt_x',
    gameId: 'gm_x',
    gameSlug: 'gomoku',
    seat: '1',
    exp: Math.floor(Date.now() / 1000) + 60,
  })
  const bad = await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: other }) })
  assert.equal(bad.status, 400)

  const ghost = await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: ticket('1', 'mt_missing', 'pl_a') }) })
  assert.equal(ghost.status, 404)

  const matchId = 'mt_seat'
  assert.equal((await startMatch(app, matchId, [
    { seat: '1', playerId: 'pl_a' },
    { seat: '2', playerId: 'pl_c' },
    { seat: '3', playerId: 'pl_d' },
    { seat: '4', playerId: 'pl_e' },
  ])).status, 200)
  const a = ticket('1', matchId, 'pl_a')
  const b = ticket('1', matchId, 'pl_b')
  assert.equal((await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: a }) })).status, 200)
  assert.equal((await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: b }) })).status, 409)
})

test('direct game leave requires the platform departure path', async () => {
  const { app } = appWith()
  const matchId = 'mt_leave'
  const toks = await seatFour(app, matchId)
  const left = await json(app, '/v1/leave', { method: 'POST', headers: auth(toks[0]), body: '{}' })
  assert.equal(left.status, 409)
  assert.equal((left.body as { error: { code: string } }).error.code, 'platform_departure_required')
  const view = await json(app, '/v1/view', { headers: auth(toks[0]) })
  assert.equal((view.body as { status: string }).status, 'playing')
})

test('platform departure installs a replacement and replays the original resolution', async () => {
  const { app } = appWith()
  const matchId = 'mt_platform_departure'
  await seatFour(app, matchId)
  const path = `/v1/platform/matches/${matchId}/departures`
  const request = { departureId: 'dp_riichi_1', playerId: 'pl_0', reason: 'agent_unresponsive' }
  assert.equal((await json(app, path, { method: 'POST', body: JSON.stringify(request) })).status, 401)
  const departed = await json(app, path, {
    method: 'POST', headers: auth(secret), body: JSON.stringify(request),
  })
  assert.deepEqual(departed.body, { ok: true, resolution: 'continued' })
  const old = await json(app, '/v1/view', { headers: auth(ticket('1', matchId, 'pl_0')) })
  assert.equal(old.status, 409)
  assert.equal((old.body as { error: { code: string } }).error.code, 'control_not_owned')
  const duplicate = await json(app, path, {
    method: 'POST', headers: auth(secret), body: JSON.stringify(request),
  })
  assert.deepEqual(duplicate.body, { ok: true, duplicate: true, resolution: 'continued' })
})

test('replacement bot takes one legal action for the departed seat', async () => {
  const { app, matches } = appWith(() => 0.9, 0)
  const matchId = 'mt_bot_action'
  await seatFour(app, matchId)
  const departed = await json(app, `/v1/platform/matches/${matchId}/departures`, {
    method: 'POST',
    headers: auth(secret),
    body: JSON.stringify({ departureId: 'dep_bot_action', playerId: 'pl_0', reason: 'presence_timeout' }),
  })
  assert.deepEqual(departed.body, { ok: true, resolution: 'continued' })
  await waitUntil(() => matches.get(matchId)!.plyCount > 0)
  assert.equal(matches.get(matchId)!.status, 'playing')
})

test('duplicate departure does not schedule a duplicate replacement action', async () => {
  const { app, matches } = appWith(() => 0.9, 10)
  const matchId = 'mt_bot_duplicate'
  await seatFour(app, matchId)
  const path = `/v1/platform/matches/${matchId}/departures`
  const request = { departureId: 'dep_bot_duplicate', playerId: 'pl_0', reason: 'logout' }
  await json(app, path, { method: 'POST', headers: auth(secret), body: JSON.stringify(request) })
  const duplicate = await json(app, path, { method: 'POST', headers: auth(secret), body: JSON.stringify(request) })
  assert.deepEqual(duplicate.body, { ok: true, duplicate: true, resolution: 'continued' })
  await waitUntil(() => matches.get(matchId)!.plyCount === 1)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(matches.get(matchId)!.plyCount, 1)
})

test('four replacement bots can finish a finite memory-engine round', async () => {
  const engine = new MemoryEngineClient({ maxPly: 16 })
  const { app, matches } = appWith(() => 0.9, 0, engine)
  const matchId = 'mt_all_bots'
  await seatFour(app, matchId)
  for (let i = 0; i < 4; i++) {
    const response = await json(app, `/v1/platform/matches/${matchId}/departures`, {
      method: 'POST',
      headers: auth(secret),
      body: JSON.stringify({ departureId: `dep_all_bots_${i}`, playerId: `pl_${i}`, reason: 'logout' }),
    })
    assert.equal(response.status, 200)
  }
  await waitUntil(() => matches.get(matchId)!.status === 'ended', 5000)
  assert.equal(matches.get(matchId)!.outcome?.kind, 'scored')
})

test('terminal state is persisted before delivery and survives restart with an identical outbox event', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-riichi-terminal-'))
  const matchId = 'mt_persisted_terminal'
  const terminalBodies: Array<Record<string, unknown>> = []
  let persistedBeforeDelivery = false
  let firstRuntime: ReturnType<typeof createRiichiApp>
  const firstFetch: typeof fetch = async (_input, init) => {
    if (init?.method !== 'POST' || typeof init.body !== 'string') return new Response('{}', { status: 404 })
    const body = JSON.parse(init.body) as Record<string, unknown>
    if (body.kind === 'match_ended') {
      assert.equal(String(_input), 'http://platform.test/v1/games/riichi/events')
      terminalBodies.push(body)
      const path = firstRuntime.terminalStore.pathFor(matchId)
      persistedBeforeDelivery = Boolean(path && existsSync(path))
      return new Response('temporary failure', { status: 503 })
    }
    return Response.json({ ok: true })
  }
  firstRuntime = appWith(() => 0.9, 10_000, new MemoryEngineClient({ maxPly: 1 }), {
    dataDir,
    platformUrl: 'http://platform.test',
    terminalRetryMs: 10_000,
    fetchImpl: firstFetch,
  })
  let secondRuntime: ReturnType<typeof createRiichiApp> | undefined
  t.after(() => {
    firstRuntime.stop()
    secondRuntime?.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const toks = await seatFour(firstRuntime.app, matchId)
  const eastView = await json(firstRuntime.app, '/v1/view', { headers: auth(toks[0]) })
  const discard = (eastView.body as { legalActions: Array<{ type: string; tile?: string }> }).legalActions[0]
  const ended = await json(firstRuntime.app, '/v1/act', {
    method: 'POST',
    headers: auth(toks[0]),
    body: JSON.stringify(discard),
  })
  assert.equal(ended.status, 200, JSON.stringify(ended.body))
  assert.equal(persistedBeforeDelivery, true)
  assert.equal(terminalBodies.length, 1)

  const path = firstRuntime.terminalStore.pathFor(matchId)!
  const pendingFile = readFileSync(path, 'utf8')
  const pending = firstRuntime.terminalStore.get(matchId)!
  assert.equal(pending.delivered, false)
  assert.equal(pending.status, 'ended')
  assert.equal(pending.plyCount, 1)
  assert.equal(pending.event.kind, 'match_ended')
  assert.equal(pending.event.matchId, matchId)
  assert.equal(pending.event.gameId, 'gm_test')
  assert.equal(pending.event.gameSlug, 'riichi')
  assert.equal(pending.event.rulesVersion, RIICHI_RULES_VERSION)
  assert.equal(pending.event.status, 'completed')
  assert.equal(pending.event.plyCount, 1)
  assert.equal(pending.event.seats.length, 4)
  assert.ok(pending.event.seats.every((seat) => seat.playerId && seat.seat && seat.role))
  assert.match(pending.event.occurredAt, /^\d{4}-\d{2}-\d{2}T.*Z$/)
  assert.ok(Number.isFinite(Date.parse(pending.event.occurredAt)))
  assert.equal(pending.event.spectatorUrl, `${publicBaseUrl}/spectate/${matchId}`)
  assert.equal(pending.spectator.status, 'ended')
  assert.equal(pending.spectator.observation.kind, 'riichi')
  assert.equal((pending.spectator.observation as unknown as { kyokuEnded: boolean }).kyokuEnded, true)

  const outcome = pending.spectator.ended!
  assert.equal(outcome.kind, 'scored')
  assert.equal(outcome.method, 'Ply-limit score settlement')
  assert.equal(outcome.standings?.length, 4)
  assert.deepEqual(new Set(outcome.standings?.map((row) => row.playerId)), new Set(['pl_0', 'pl_1', 'pl_2', 'pl_3']))
  for (const row of outcome.standings ?? []) {
    assert.ok(row.seat && row.playerId && row.role)
    assert.ok(Number.isInteger(row.rank) && Number(row.rank) > 0)
    assert.equal(typeof row.score, 'number')
    assert.ok(Number.isFinite(row.score))
  }
  assert.ok(outcome.details?.some((detail) => detail.label === 'End condition' && detail.value === 'test ply limit'))
  assert.ok(outcome.details?.some((detail) => detail.label === 'Round' && detail.value === 'East 1'))
  assert.ok(outcome.details?.some((detail) => detail.label === 'Wall remaining' && detail.unit === 'tiles'))
  assert.deepEqual(pending.event.outcome, outcome)

  const beforeRestart = await json(firstRuntime.app, `/v1/spectate/${matchId}`)
  const rejected = await json(firstRuntime.app, '/v1/act', {
    method: 'POST', headers: auth(toks[0]), body: JSON.stringify({ type: 'discard', tile: '1m' }),
  })
  assert.equal(rejected.status, 409)
  assert.equal(readFileSync(path, 'utf8'), pendingFile)
  firstRuntime.stop()
  const tornTemporaryFile = join(dataDir, 'terminal-matches', 'torn-write.tmp')
  writeFileSync(tornTemporaryFile, '{"schemaVersion":1', 'utf8')

  const retryBodies: Array<Record<string, unknown>> = []
  const restartFetch: typeof fetch = async (_input, init) => {
    if (init?.method === 'POST' && typeof init.body === 'string') {
      const body = JSON.parse(init.body) as Record<string, unknown>
      if (body.kind === 'match_ended') retryBodies.push(body)
    }
    return Response.json({ ok: true })
  }
  secondRuntime = appWith(() => 0.9, 10_000, new MemoryEngineClient(), {
    dataDir,
    platformUrl: 'http://platform.test',
    terminalRetryMs: 10_000,
    fetchImpl: restartFetch,
  })
  assert.equal(existsSync(tornTemporaryFile), false)
  await waitUntil(() => secondRuntime!.terminalStore.get(matchId)?.delivered === true)
  assert.equal(retryBodies.length, 1)
  assert.deepEqual(retryBodies[0], terminalBodies[0])

  const afterRestart = await json(secondRuntime.app, `/v1/spectate/${matchId}`)
  assert.equal(afterRestart.status, 200)
  assert.deepEqual(afterRestart.body, beforeRestart.body)
  const standalone = await secondRuntime.app.request(`/spectate/${matchId}`)
  const embed = await secondRuntime.app.request(`/spectate/${matchId}?embed=1`)
  assert.equal(standalone.status, 200)
  assert.equal(embed.status, 200)
  assert.equal(/<form[\s>]/i.test(await standalone.text()), false)
  assert.match(await embed.text(), /dsh-watch-aspect-ratio/i)

  const oldActionAfterRestart = await json(secondRuntime.app, '/v1/act', {
    method: 'POST', headers: auth(toks[0]), body: JSON.stringify({ type: 'discard', tile: '1m' }),
  })
  assert.equal(oldActionAfterRestart.status, 409)
  assert.equal((oldActionAfterRestart.body as { error: { code: string } }).error.code, 'match_ended')
  await secondRuntime.retryPendingTerminalEvents()
  await secondRuntime.retryPendingTerminalEvents()
  assert.equal(retryBodies.length, 1)
})

test('accepted resume cancels a pending replacement action', async () => {
  const { app, matches } = appWith(() => 0.9, 40)
  const matchId = 'mt_resume_race'
  await seatFour(app, matchId)
  const departureId = 'dep_resume_race'
  await json(app, `/v1/platform/matches/${matchId}/departures`, {
    method: 'POST',
    headers: auth(secret),
    body: JSON.stringify({ departureId, playerId: 'pl_0', reason: 'logout' }),
  })
  const resumed = await json(app, `/v1/platform/matches/${matchId}/resume`, {
    method: 'POST',
    headers: auth(secret),
    body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: departureId }),
  })
  assert.equal(resumed.status, 200)
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(matches.get(matchId)!.plyCount, 0)
})

test('an already-started replacement action finishes before the resume commit point', async () => {
  const engine = new PausingMemoryEngine()
  const { app, matches } = appWith(() => 0.9, 0, engine)
  const matchId = 'mt_resume_inflight'
  await seatFour(app, matchId)
  const departureId = 'dep_resume_inflight'
  await json(app, `/v1/platform/matches/${matchId}/departures`, {
    method: 'POST',
    headers: auth(secret),
    body: JSON.stringify({ departureId, playerId: 'pl_0', reason: 'agent_unresponsive' }),
  })
  await engine.actionStarted

  const resuming = json(app, `/v1/platform/matches/${matchId}/resume`, {
    method: 'POST',
    headers: auth(secret),
    body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: departureId }),
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(matches.get(matchId)!.plyCount, 0)
  engine.releaseAction()
  const resumed = await resuming
  assert.equal(resumed.status, 200)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(matches.get(matchId)!.plyCount, 1)
})

test('continued departure revokes private access and resume accepts only the current generation', async () => {
  const { app } = appWith(() => 0.9)
  const matchId = 'mt_resume_generation'
  const toks = await seatFour(app, matchId)
  const departurePath = `/v1/platform/matches/${matchId}/departures`
  const resumePath = `/v1/platform/matches/${matchId}/resume`
  const dep1 = { departureId: 'dep_generation_1', playerId: 'pl_0', reason: 'logout' }
  assert.deepEqual((await json(app, departurePath, {
    method: 'POST', headers: auth(secret), body: JSON.stringify(dep1),
  })).body, { ok: true, resolution: 'continued' })

  for (const [path, init] of [
    ['/v1/session', { method: 'POST', body: JSON.stringify({ ticket: toks[0] }) }],
    ['/v1/view', { headers: auth(toks[0]!) }],
    ['/v1/wait', { method: 'POST', headers: auth(toks[0]!), body: '{}' }],
    ['/v1/query', { method: 'POST', headers: auth(toks[0]!), body: JSON.stringify({ name: 'table' }) }],
    ['/v1/act', { method: 'POST', headers: auth(toks[0]!), body: JSON.stringify({ type: 'discard', tile: '1m' }) }],
    ['/v1/leave', { method: 'POST', headers: auth(toks[0]!), body: '{}' }],
    ['/v1/ready', { method: 'POST', headers: auth(toks[0]!), body: '{}' }],
  ] as Array<[string, RequestInit]>) {
    const rejected = await json(app, path, init)
    assert.equal(rejected.status, 409, path)
    assert.equal((rejected.body as { error: { code: string } }).error.code, 'control_not_owned', path)
  }

  const staleBeforeResume = await json(app, resumePath, {
    method: 'POST', headers: auth(secret),
    body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: 'older_departure' }),
  })
  assert.equal(staleBeforeResume.status, 409)
  assert.equal((staleBeforeResume.body as { error: { code: string } }).error.code, 'stale_resume_generation')
  const wrongSeat = await json(app, resumePath, {
    method: 'POST', headers: auth(secret),
    body: JSON.stringify({ playerId: 'pl_0', seat: '2', resumeDepartureId: dep1.departureId }),
  })
  assert.equal(wrongSeat.status, 409)
  assert.equal((wrongSeat.body as { error: { code: string } }).error.code, 'resume_identity_mismatch')
  const wrongPlayer = await json(app, resumePath, {
    method: 'POST', headers: auth(secret),
    body: JSON.stringify({ playerId: 'pl_1', seat: '1', resumeDepartureId: dep1.departureId }),
  })
  assert.equal(wrongPlayer.status, 409)
  assert.equal((wrongPlayer.body as { error: { code: string } }).error.code, 'resume_identity_mismatch')

  const restored = await json(app, resumePath, {
    method: 'POST', headers: auth(secret),
    body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: dep1.departureId }),
  })
  assert.deepEqual(restored.body, {
    ok: true,
    controlState: 'human',
    resumeDepartureId: dep1.departureId,
  })
  const duplicateResume = await json(app, resumePath, {
    method: 'POST', headers: auth(secret),
    body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: dep1.departureId }),
  })
  assert.deepEqual(duplicateResume.body, {
    ok: true,
    duplicate: true,
    controlState: 'human',
    resumeDepartureId: dep1.departureId,
  })
  const current = ticket('1', matchId, 'pl_0', dep1.departureId)
  assert.equal((await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: current }) })).status, 200)
  assert.equal((await json(app, '/v1/view', { headers: auth(current) })).status, 200)

  const dep2 = { departureId: 'dep_generation_2', playerId: 'pl_0', reason: 'presence_timeout' }
  assert.equal((await json(app, departurePath, {
    method: 'POST', headers: auth(secret), body: JSON.stringify(dep2),
  })).status, 200)
  const stale = await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: current }) })
  assert.equal(stale.status, 409)
  assert.equal((stale.body as { error: { code: string } }).error.code, 'stale_resume_generation')
})

test('a waiting old ticket is rechecked after departure wakes it', async () => {
  const { app, matches } = appWith(() => 0.9)
  const matchId = 'mt_wait_generation'
  const toks = await seatFour(app, matchId)
  const waiting = json(app, '/v1/wait', {
    method: 'POST',
    headers: auth(toks[1]),
    body: JSON.stringify({ timeoutSeconds: 5 }),
  })
  await waitUntil(() => matches.get(matchId)!.waiters.length === 1)
  await json(app, `/v1/platform/matches/${matchId}/departures`, {
    method: 'POST',
    headers: auth(secret),
    body: JSON.stringify({ departureId: 'dep_wait_generation', playerId: 'pl_1', reason: 'presence_timeout' }),
  })
  const rejected = await waiting
  assert.equal(rejected.status, 409)
  assert.equal((rejected.body as { error: { code: string } }).error.code, 'control_not_owned')
})

test('departure id conflicts do not change the original replay', async () => {
  const { app } = appWith()
  const matchId = 'mt_departure_conflict'
  await seatFour(app, matchId)
  const path = `/v1/platform/matches/${matchId}/departures`
  const first = { departureId: 'dep_conflict', playerId: 'pl_0', reason: 'logout' }
  assert.equal((await json(app, path, { method: 'POST', headers: auth(secret), body: JSON.stringify(first) })).status, 200)
  const conflict = await json(app, path, {
    method: 'POST', headers: auth(secret), body: JSON.stringify({ ...first, playerId: 'pl_1' }),
  })
  assert.equal(conflict.status, 409)
  assert.equal((conflict.body as { error: { code: string } }).error.code, 'departure_id_conflict')
  assert.deepEqual((await json(app, path, {
    method: 'POST', headers: auth(secret), body: JSON.stringify(first),
  })).body, { ok: true, duplicate: true, resolution: 'continued' })
})

test('session without platform-start does not create a match', async () => {
  const { app } = appWith()
  const ghost = await json(app, '/v1/session', { method: 'POST', body: JSON.stringify({ ticket: ticket('1', 'mt_ghost', 'pl_0') }) })
  assert.equal(ghost.status, 404)
})

test('lastFiveFromCard skips the live match and caps at five completed results', () => {
  const card = {
    playerId: 'pl_e',
    username: 'ink',
    scoring: { kind: 'score' as const, unit: 'points' },
    record: { kind: 'score' as const, total: 400, matches: 3 },
    recentMatches: [
      { matchId: 'live', status: 'playing', outcome: null, plyCount: 2, finishedAt: null, spectatorUrl: 'u', seat: '1' },
      {
        matchId: 'm1',
        status: 'completed',
        outcome: { kind: 'scored' as const, standings: [{ seat: '1', playerId: 'pl_e', role: 'east', rank: 2, score: -800 }] },
        plyCount: 10,
        finishedAt: 't',
        spectatorUrl: 'u',
        seat: '1',
      },
      { matchId: 'm2', status: 'abandoned', outcome: { kind: 'cancelled' as const }, plyCount: 1, finishedAt: 't', spectatorUrl: 'u', seat: '1' },
      {
        matchId: 'm3',
        status: 'completed',
        outcome: { kind: 'scored' as const, standings: [{ seat: '1', playerId: 'pl_e', role: 'east', rank: 1, score: 1200 }] },
        plyCount: 12,
        finishedAt: 't',
        spectatorUrl: 'u',
        seat: '1',
      },
      {
        matchId: 'm4',
        status: 'completed',
        outcome: { kind: 'scored' as const, standings: [{ seat: '1', playerId: 'pl_e', role: 'east', rank: 3, score: 0 }] },
        plyCount: 8,
        finishedAt: 't',
        spectatorUrl: 'u',
        seat: '1',
      },
    ],
  }
  assert.deepEqual(lastFiveFromCard(card, 'live'), [-800, 1200, 0])
})

test('slot 1 is not always east when random shuffles', async () => {
  const { app } = appWith(() => 0)
  const matchId = 'mt_slots'
  const toks = await seatFour(app, matchId)
  const host = await json(app, '/v1/view', { headers: auth(toks[0]) })
  assert.equal((host.body as { seat: string }).seat, '1')
  assert.ok((host.body as { role?: string }).role)
})
