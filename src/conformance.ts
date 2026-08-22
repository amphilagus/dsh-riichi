import { DEFAULT_TICKET_TTL_SECONDS, PROTOCOL_VERSION, signTicket } from 'dsh-gaming-protocol'
import { DEFAULT_GAME_SECRET, DEFAULT_PORT, RIICHI_RULES_VERSION, RIICHI_SLUG } from './version.ts'

function arg(name: string, fallback?: string): string {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  const env = process.env[name.replaceAll('-', '_').toUpperCase()]
  if (env) return env
  if (fallback !== undefined) return fallback
  throw new Error(`missing --${name}`)
}

const baseUrl = arg('base-url', `http://127.0.0.1:${DEFAULT_PORT}`).replace(/\/$/, '')
const secret = arg('secret', DEFAULT_GAME_SECRET)
const header = { 'Dsh-Gaming-Protocol': PROTOCOL_VERSION, 'content-type': 'application/json', accept: 'application/json' }

async function json(path: string, init?: RequestInit) {
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers: { ...header, ...init?.headers } })
  const text = await res.text()
  let body: unknown = text
  try { body = JSON.parse(text) } catch { /* raw */ }
  return { status: res.status, body, contentType: res.headers.get('content-type') ?? '', res }
}

function ticket(seat: string, matchId: string, playerId: string, resumeDepartureId?: string) {
  return signTicket(secret, {
    iss: 'conformance',
    playerId,
    matchId,
    gameId: 'gm_conformance',
    gameSlug: RIICHI_SLUG,
    seat,
    exp: Math.floor(Date.now() / 1000) + DEFAULT_TICKET_TTL_SECONDS,
    ...(resumeDepartureId ? { resumeDepartureId } : {}),
  })
}

function fail(msg: string): never {
  console.error(`FAIL ${msg}`)
  process.exit(1)
}

function expect(cond: unknown, msg: string) {
  if (!cond) fail(msg)
}

const matchId = `mt_conf_${Date.now()}`
const toks = ['1', '2', '3', '4'].map((seat, i) => ticket(seat, matchId, `pl_${i}`))

const meta = await json('/v1/meta')
expect(meta.status === 200, `meta ${meta.status}`)
const manifest = meta.body as {
  spectatorUrlTemplate?: string
  slug?: string
  rulesVersion?: string
  minPlayers?: number
  maxPlayers?: number
  watchSurface?: { aspectRatio?: string; fit?: string }
  capabilities?: string[]
}
expect(manifest.slug === RIICHI_SLUG, 'meta slug')
expect(manifest.rulesVersion === 'riichi-kyoku-0.1', 'meta rulesVersion')
expect(manifest.minPlayers === 4 && manifest.maxPlayers === 4, 'four players')
expect(typeof manifest.spectatorUrlTemplate === 'string' && manifest.spectatorUrlTemplate.includes('{matchId}'), 'spectator template')
expect(manifest.watchSurface?.fit === 'contain', 'watchSurface.fit')
expect(manifest.watchSurface?.aspectRatio === '16 / 9', 'watchSurface.aspectRatio')
expect(manifest.capabilities?.includes('leave') === false, 'meta must not advertise direct leave')
expect((manifest as { scoring?: { kind?: string } }).scoring?.kind === 'score', 'scoring score')

const how = await json('/v1/how-to-play')
expect(how.status === 200, `how-to-play ${how.status}`)
const howBody = how.body as { slug?: string; markdown?: string; actSchema?: { oneOf?: Array<{ properties?: { type?: { const?: string } } }> } }
expect(howBody.slug === RIICHI_SLUG, 'how-to-play slug')
expect(typeof howBody.markdown === 'string' && howBody.markdown.length >= 64, 'how-to-play markdown')
const kinds = (howBody.actSchema?.oneOf ?? []).map((s) => s.properties?.type?.const)
expect(kinds.includes('discard') && kinds.includes('pass'), 'how-to-play actSchema discard and pass')
const queries = (how.body as { queries?: Record<string, unknown> }).queries
expect(Boolean(queries?.table) && Boolean(queries?.recent) && Boolean(queries?.tenpai_after_discard), 'how-to-play queries')

const html = await fetch(`${baseUrl}/spectate/probe`, { headers: { accept: 'text/html' } })
expect(html.status === 200, `spectate html ${html.status}`)
expect((html.headers.get('content-type') ?? '').includes('text/html'), 'spectate is html')
const htmlBody = await html.text()
expect(htmlBody.length > 32, 'spectate html too small')
expect(!/<form[\s>]/i.test(htmlBody), 'spectator page must not include a form')

const embed = await fetch(`${baseUrl}/spectate/probe?embed=1`, { headers: { accept: 'text/html' } })
expect(embed.status === 200, `embed html ${embed.status}`)
const embedBody = await embed.text()
expect(embedBody.length > 32, 'embed html too small')
expect(!/<form[\s>]/i.test(embedBody), 'embed must not include a form')
expect(/dsh-watch-aspect-ratio/i.test(embedBody), 'embed aspect-ratio meta')
expect(!embedBody.includes('permalink'), 'embed has no permalink')

const sneak = await json('/v1/act', { method: 'POST', body: JSON.stringify({ type: 'discard', tile: '1m' }) })
expect(sneak.status === 401 || sneak.status === 403, `unauthenticated act must fail, got ${sneak.status}`)
const sneakQuery = await json('/v1/query', { method: 'POST', body: JSON.stringify({ name: 'tenpai_after_discard', args: { tile: '1m' } }) })
expect(sneakQuery.status === 401 || sneakQuery.status === 403, `unauthenticated query must fail, got ${sneakQuery.status}`)

const startBody = {
  matchId,
  gameId: 'gm_conformance',
  gameSlug: RIICHI_SLUG,
  rulesVersion: RIICHI_RULES_VERSION,
  seats: ['1', '2', '3', '4'].map((seat, i) => ({ seat, playerId: `pl_${i}` })),
}
const sneakStart = await json('/v1/platform/matches', { method: 'POST', body: JSON.stringify(startBody) })
expect(sneakStart.status === 401 || sneakStart.status === 403, `unauthenticated platform start must fail, got ${sneakStart.status}`)

const started = await json('/v1/platform/matches', {
  method: 'POST',
  headers: { authorization: `Bearer ${secret}` },
  body: JSON.stringify(startBody),
})
expect(started.status === 200, `platform start ${started.status} ${JSON.stringify(started.body)}`)
const startedSeats = (started.body as { seats?: Array<{ role?: string }> }).seats ?? []
expect(startedSeats.length === 4 && startedSeats.every((row) => typeof row.role === 'string' && row.role.length > 0), 'start assigns roles')

const ghost = await json('/v1/session', { method: 'POST', body: JSON.stringify({ ticket: ticket('1', `mt_ghost_${Date.now()}`, 'pl_ghost') }) })
expect(ghost.status === 404, `session without platform-start must 404, got ${ghost.status}`)

for (const tok of toks) {
  const joined = await json('/v1/session', { method: 'POST', body: JSON.stringify({ ticket: tok }) })
  expect(joined.status === 200, `session ${joined.status}`)
  expect(typeof (joined.body as { role?: string }).role === 'string' && (joined.body as { role: string }).role.length > 0, 'session role required')
}
const spectatorUrl = ((await json('/v1/session', { method: 'POST', body: JSON.stringify({ ticket: toks[0] }) })).body as { spectatorUrl: string }).spectatorUrl
expect(spectatorUrl.includes(matchId), 'session spectatorUrl contains matchId')

const liveHtml = await fetch(spectatorUrl, { headers: { accept: 'text/html' } })
expect(liveHtml.status === 200, `live spectator ${liveHtml.status}`)

const recoveryDepartureId = `dep_conf_${Date.now()}`
const departed = await json(`/v1/platform/matches/${matchId}/departures`, {
  method: 'POST',
  headers: { authorization: `Bearer ${secret}` },
  body: JSON.stringify({
    departureId: recoveryDepartureId,
    playerId: 'pl_0',
    reason: 'agent_unresponsive',
  }),
})
expect(departed.status === 200, `departure ${departed.status} ${JSON.stringify(departed.body)}`)
expect((departed.body as { resolution?: string }).resolution === 'continued', 'departure continues with replacement')
const revoked = await json('/v1/view', { headers: { authorization: `Bearer ${toks[0]}` } })
expect(revoked.status === 409, `opening ticket must be revoked, got ${revoked.status}`)
expect((revoked.body as { error?: { code?: string } }).error?.code === 'control_not_owned', 'opening ticket control_not_owned')

const staleResume = await json(`/v1/platform/matches/${matchId}/resume`, {
  method: 'POST',
  headers: { authorization: `Bearer ${secret}` },
  body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: `${recoveryDepartureId}_stale` }),
})
expect(staleResume.status === 409, `stale resume must 409, got ${staleResume.status}`)
expect((staleResume.body as { error?: { code?: string } }).error?.code === 'stale_resume_generation', 'stale resume generation code')

const resumed = await json(`/v1/platform/matches/${matchId}/resume`, {
  method: 'POST',
  headers: { authorization: `Bearer ${secret}` },
  body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: recoveryDepartureId }),
})
expect(resumed.status === 200, `resume ${resumed.status} ${JSON.stringify(resumed.body)}`)
const duplicateResume = await json(`/v1/platform/matches/${matchId}/resume`, {
  method: 'POST',
  headers: { authorization: `Bearer ${secret}` },
  body: JSON.stringify({ playerId: 'pl_0', seat: '1', resumeDepartureId: recoveryDepartureId }),
})
expect(duplicateResume.status === 200 && (duplicateResume.body as { duplicate?: boolean }).duplicate === true, 'resume is idempotent')
toks[0] = ticket('1', matchId, 'pl_0', recoveryDepartureId)
const restoredSession = await json('/v1/session', { method: 'POST', body: JSON.stringify({ ticket: toks[0] }) })
expect(restoredSession.status === 200, `restored session ${restoredSession.status}`)
const oldAfterResume = await json('/v1/view', {
  headers: { authorization: `Bearer ${ticket('1', matchId, 'pl_0')}` },
})
expect(oldAfterResume.status === 409, `opening ticket remains revoked after resume, got ${oldAfterResume.status}`)

const playing = await json('/v1/view', { headers: { authorization: `Bearer ${toks[0]}` } })
expect((playing.body as { status?: string }).status === 'playing', 'session joins already-playing')
expect((playing.body as { seat?: string }).seat === '1', 'playing view.seat is hall slot')
expect(typeof (playing.body as { role?: string }).role === 'string' && (playing.body as { role: string }).role.length > 0, 'playing view has role')

const sneakReady = await json('/v1/ready', { method: 'POST', body: JSON.stringify({ ready: true }) })
expect(sneakReady.status === 401 || sneakReady.status === 403, `unauthenticated ready must fail, got ${sneakReady.status}`)
const playingReady = await json('/v1/ready', {
  method: 'POST',
  headers: { authorization: `Bearer ${toks[0]}` },
  body: JSON.stringify({ ready: true }),
})
expect(playingReady.status === 409, `ready on a playing match must 409, got ${playingReady.status}`)

type View = {
  seat: string
  role?: string
  yourTurn: boolean
  status: string
  legalActions: Array<{ type: string; tile?: string; sequence?: string[] }>
  observation: { kind?: string; players?: Array<{ role: string; hand?: string[]; tileCount?: number }> }
}
async function viewOf(tok: string): Promise<View> {
  const v = await json('/v1/view', { headers: { authorization: `Bearer ${tok}` } })
  expect(v.status === 200, `view ${v.status}`)
  const body = v.body as View
  expect(body.seat === '1' || body.seat === '2' || body.seat === '3' || body.seat === '4', 'playing view.seat stays hall slot')
  return body
}

const views = []
for (const tok of toks) views.push(await viewOf(tok))
expect(views.every((v) => v.role), 'roles assigned')
expect(new Set(views.map((v) => v.role)).size === 4, 'four distinct winds')

const eastIdx = views.findIndex((v) => v.role === 'east')
expect(eastIdx >= 0 && views[eastIdx].yourTurn, 'east to discard')
const discard = views[eastIdx].legalActions.find((a) => a.type === 'discard')
expect(Boolean(discard), 'east has a discard')

async function act(tok: string, body: unknown) {
  return json('/v1/act', {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}` },
    body: JSON.stringify(body),
  })
}

const first = await act(toks[eastIdx], discard)
expect(first.status === 200, `first discard ${first.status} ${JSON.stringify(first.body)}`)

const after = []
for (const tok of toks) after.push(await viewOf(tok))
const responders = after.filter((v) => v.yourTurn && v.legalActions.some((a) => a.type === 'pass'))
for (const v of responders) {
  const tok = toks[after.indexOf(v)]
  const passed = await act(tok, { type: 'pass' })
  expect(passed.status === 200, `pass ${passed.status}`)
}

const progressed = await viewOf(toks[eastIdx])
expect(
  progressed.status === 'ended' || progressed.observation.kind === 'riichi',
  'table still a riichi observation after first discard',
)

const queried = await json('/v1/query', {
  method: 'POST',
  headers: { authorization: `Bearer ${toks[eastIdx]}` },
  body: JSON.stringify({
    name: 'tenpai_after_discard',
    args: { tile: progressed.observation.players?.find((p) => p.role === progressed.role)?.hand?.[0] ?? '1m' },
  }),
})
expect(queried.status === 200 && (queried.body as { name?: string }).name === 'tenpai_after_discard', 'tenpai query')

const tableQ = await json('/v1/query', {
  method: 'POST',
  headers: { authorization: `Bearer ${toks[eastIdx]}` },
  body: JSON.stringify({ name: 'table', args: {} }),
})
expect(tableQ.status === 200 && (tableQ.body as { name?: string }).name === 'table', 'table query')
const tablePlayers = ((tableQ.body as { result?: { players?: unknown[] } }).result?.players) ?? []
expect(tablePlayers.length === 4, 'table has four seats')

const recentQ = await json('/v1/query', {
  method: 'POST',
  headers: { authorization: `Bearer ${toks[eastIdx]}` },
  body: JSON.stringify({ name: 'recent', args: {} }),
})
expect(recentQ.status === 200 && (recentQ.body as { name?: string }).name === 'recent', 'recent query')
const recentActions = ((recentQ.body as { result?: { actions?: unknown[] } }).result?.actions) ?? []
expect(Array.isArray(recentActions) && recentActions.length >= 1, 'recent has actions')

for (let step = 0; step < 80; step++) {
  const live = []
  for (const tok of toks) live.push(await viewOf(tok))
  if (live[0].status === 'ended') break
  const movers = live
    .map((v, i) => ({ v, tok: toks[i] }))
    .filter((row) => row.v.yourTurn && row.v.legalActions.length)
  if (!movers.length) break
  for (const row of movers) {
    const preferred = row.v.legalActions.find((a) => a.type === 'tsumo' || a.type === 'ron')
      ?? row.v.legalActions.find((a) => a.type === 'pass')
      ?? row.v.legalActions.find((a) => a.type === 'discard')
      ?? row.v.legalActions[0]
    const res = await act(row.tok, preferred)
    if (res.status !== 200) break
  }
}

const spec = await json(`/v1/spectate/${matchId}`)
expect(spec.status === 200, 'json spectate')
const specObs = (spec.body as { observation: { players?: Array<{ hand?: unknown; tileCount?: number }> } }).observation
const specPlayers = specObs.players ?? []
expect(specPlayers.length === 4, 'spectator has four players')
expect(specPlayers.every((p) => Array.isArray(p.hand) && p.hand.length === (p.tileCount ?? -1)), 'spectator has all hands')
const fog = await viewOf(toks[0])
const own = fog.observation.players?.find((p) => p.role === fog.role)
const others = (fog.observation.players ?? []).filter((p) => p.role !== fog.role)
expect(Array.isArray(own?.hand), 'player sees own hand')
expect(others.every((p) => !Array.isArray(p.hand)), 'player does not see other hands')

console.log('PASS dsh-riichi conformance')
console.log(`spectatorUrl ${spectatorUrl}`)
