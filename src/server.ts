import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { join } from 'node:path'
import {
  assertMatchEvent,
  DEPARTURE_REASONS,
  PROTOCOL_VERSION,
  POINTS_SCORING,
  lastFiveFromCard,
  relateViewEvents,
  signEvent,
  spectatorUrlFor,
  verifyEvent,
  verifyTicket,
  type DepartureResolution,
  type GameManifest,
  type GamePlayerCard,
  type LastFiveMark,
  type MatchEvent,
  type MatchOutcome,
  type MatchStanding,
  type PlayerRecord,
  type PlatformDepartureRequest,
  type PlatformResumeRequest,
  type PlayerView,
  type SpectatorView,
  type UntaggedViewEvent,
} from 'dsh-gaming-protocol'
import { chooseBotAction } from './bot.ts'
import { EngineError, type EngineClient } from './engine-client.ts'
import { riichiHowToPlay } from './how-to-play.ts'
import { RIICHI_WATCH_SURFACE, renderSpectatorHtml } from './spectator-html.ts'
import { tileSvg } from './tile-assets.ts'
import { TerminalStore, type PersistedTerminalMatch } from './terminal-store.ts'
import { emptyObservation, type EnginePlyEvent, type EngineSnapshot, type RiichiObservation } from './types.ts'
import { MAX_PLAYERS, MIN_PLAYERS, RIICHI_RULES_VERSION, RIICHI_SLUG, ROLES, type Role } from './version.ts'

export interface RiichiConfig {
  secret: string
  publicBaseUrl: string
  engine: EngineClient
  platformUrl?: string
  /** Return a value in [0, 1). Used to shuffle winds. Defaults to Math.random. */
  random?: () => number
  seed?: number
  /** Delay between replacement actions. Defaults to 500ms; tests may use 0. */
  botActionDelayMs?: number
  /** Durable terminal-match directory. Defaults to ./data; null is test-only in-memory mode. */
  dataDir?: string | null
  /** Delay between terminal outbox retries. Defaults to 5000ms. */
  terminalRetryMs?: number
  /** Timeout for one terminal-event delivery attempt. Defaults to 5000ms. */
  terminalEventTimeoutMs?: number
  /** Test seam for platform HTTP. Defaults to global fetch. */
  fetchImpl?: typeof fetch
}

export type LastFiveResult = LastFiveMark

interface RosterEntry {
  seat: Role
  playerId: string
  username?: string
  record?: PlayerRecord
  lastFive?: LastFiveResult[]
}

export { lastFiveFromCard }

interface MatchRecord {
  matchId: string
  gameId: string
  gameSlug: string
  spectatorUrl: string
  ticketSeats: Map<string, string>
  seats: Map<Role, string>
  roster: Map<Role, RosterEntry>
  status: 'waiting' | 'playing' | 'ended'
  outcome?: MatchOutcome
  lastError?: { code: string; message: string }
  waiters: Array<() => void>
  startedPosted: boolean
  endedPosted: boolean
  eventsBySeat: Map<string, EnginePlyEvent[]>
  lastSnap?: EngineSnapshot
  plyCount: number
  departureResults: Map<string, {
    playerId: string
    reason: string
    resolution: 'continued' | 'ended'
  }>
  controls: Map<string, {
    state: 'human' | 'bot'
    activeDepartureId?: string
    acceptedResumeDepartureId?: string
  }>
  transitionTail: Promise<void>
  botTimer?: ReturnType<typeof setTimeout>
}

type TicketClaims = ReturnType<typeof verifyTicket> & { resumeDepartureId?: string }

function bearer(header: string | undefined): string | undefined {
  if (!header) return undefined
  const [kind, token] = header.split(' ')
  if (kind?.toLowerCase() !== 'bearer' || !token) return undefined
  return token
}

function error(status: number, code: string, message: string, extra?: Record<string, unknown>) {
  return Response.json({ error: { code, message }, ...extra }, { status })
}

function shuffleInPlace<T>(items: T[], random: () => number): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}

export function buildManifest(config: RiichiConfig): GameManifest {
  const baseUrl = config.publicBaseUrl.replace(/\/$/, '')
  return {
    protocolVersion: PROTOCOL_VERSION,
    slug: RIICHI_SLUG,
    displayName: 'Riichi Mahjong (立直麻将)',
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    rulesVersion: RIICHI_RULES_VERSION,
    baseUrl,
    spectatorUrlTemplate: `${baseUrl}/spectate/{matchId}`,
    watchSurface: RIICHI_WATCH_SURFACE,
    capabilities: ['view', 'wait', 'act', 'spectate', 'query'],
    scoring: POINTS_SCORING,
  }
}

export function createRiichiApp(config: RiichiConfig) {
  const matches = new Map<string, MatchRecord>()
  const terminalStore = new TerminalStore(config.dataDir === undefined ? join(process.cwd(), 'data') : config.dataDir)
  const loadedTerminalMatches = terminalStore.all()
  for (const record of loadedTerminalMatches) {
    const event = verifyEvent(config.secret, record.event)
    assertMatchEvent(event, { requireCompleteOutcome: true })
    if (
      event.spectatorUrl !== record.spectator.spectatorUrl
      || event.plyCount !== record.plyCount
      || JSON.stringify(event.outcome) !== JSON.stringify(record.spectator.ended)
    ) {
      throw new Error(`inconsistent terminal match ${record.matchId}`)
    }
  }
  const terminalMatches = new Map(loadedTerminalMatches.map((record) => [record.matchId, record]))
  const platformFetch = config.fetchImpl ?? fetch
  const terminalDeliveries = new Set<string>()
  let terminalRetryTimer: ReturnType<typeof setTimeout> | undefined
  const manifest = () => buildManifest(config)

  function specUrl(matchId: string): string {
    return spectatorUrlFor(manifest().spectatorUrlTemplate, matchId)
  }

  function spectatorUrlOf(matchId: string): string {
    return terminalMatches.get(matchId)?.spectator.spectatorUrl ?? matches.get(matchId)?.spectatorUrl ?? specUrl(matchId)
  }

  function terminalRetryMs() {
    const configured = config.terminalRetryMs ?? 5000
    return Number.isFinite(configured) ? Math.max(1, Math.floor(configured)) : 5000
  }

  function terminalEventTimeoutMs() {
    const configured = config.terminalEventTimeoutMs ?? 5000
    return Number.isFinite(configured) ? Math.max(100, Math.floor(configured)) : 5000
  }

  function eventsForViewer(match: MatchRecord, viewer: string): PlayerView['events'] {
    return relateViewEvents(viewer, match.eventsBySeat as Map<string, UntaggedViewEvent[]>)
  }

  function wake(match: MatchRecord) {
    const waiters = match.waiters.splice(0)
    for (const w of waiters) w()
  }

  function transition<T>(match: MatchRecord, operation: () => Promise<T> | T): Promise<T> {
    const run = match.transitionTail.then(operation, operation)
    match.transitionTail = run.then(() => undefined, () => undefined)
    return run
  }

  function cancelBotTimer(match: MatchRecord) {
    if (match.botTimer === undefined) return
    clearTimeout(match.botTimer)
    match.botTimer = undefined
  }

  function botDelayMs() {
    const configured = config.botActionDelayMs ?? 500
    return Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : 500
  }

  function seatOf(match: MatchRecord, playerId: string): Role | undefined {
    for (const [seat, id] of match.seats) {
      if (id === playerId) return seat
    }
    return undefined
  }

  function slotOf(match: MatchRecord, playerId: string): string | undefined {
    for (const [slot, id] of match.ticketSeats) {
      if (id === playerId) return slot
    }
    return undefined
  }

  function assertTicketControl(match: MatchRecord, claims: TicketClaims) {
    const control = match.controls.get(claims.playerId)
    if (!control) {
      throw Object.assign(new Error('player is not seated in this match'), { status: 403, code: 'not_seated' })
    }
    if (control.state === 'bot') {
      if (claims.resumeDepartureId && claims.resumeDepartureId !== control.activeDepartureId) {
        throw Object.assign(new Error('resume ticket belongs to an older control generation'), {
          status: 409,
          code: 'stale_resume_generation',
        })
      }
      throw Object.assign(new Error('seat is currently controlled by a replacement'), {
        status: 409,
        code: 'control_not_owned',
      })
    }
    const accepted = control.acceptedResumeDepartureId
    if (accepted === undefined && claims.resumeDepartureId === undefined) return
    if (accepted !== undefined && claims.resumeDepartureId === accepted) return
    throw Object.assign(
      new Error(claims.resumeDepartureId ? 'resume ticket belongs to an older control generation' : 'ticket no longer owns this seat'),
      { status: 409, code: claims.resumeDepartureId ? 'stale_resume_generation' : 'control_not_owned' },
    )
  }

  function enginePlayerOf(role: Role): number {
    return ROLES.indexOf(role)
  }

  function seatList(match: MatchRecord) {
    return [...match.ticketSeats.entries()].map(([seat, playerId]) => {
      const role = seatOf(match, playerId)
      return role ? { seat, playerId, role } : { seat, playerId }
    })
  }

  function rosterList(match: MatchRecord): RosterEntry[] {
    return [...match.roster.values()]
  }

  function observationOf(match: MatchRecord, role?: Role): RiichiObservation {
    const snap = match.lastSnap
    if (!snap) return emptyObservation()
    const obs = snap.observation
    if (!role) return obs
    return {
      ...obs,
      players: obs.players.map((p) => {
        if (p.role === role) return p
        const { hand: _hand, drawn: _drawn, ...rest } = p
        return rest
      }),
    }
  }

  async function refreshSnap(match: MatchRecord, player?: number): Promise<EngineSnapshot | undefined> {
    if (match.status === 'waiting') return undefined
    const snap = player === undefined
      ? await config.engine.publicSnapshot(match.matchId)
      : await config.engine.playerSnapshot(match.matchId, player)
    match.lastSnap = snap
    match.plyCount = snap.plyCount
    return snap
  }

  async function viewFor(match: MatchRecord, slot: string): Promise<PlayerView> {
    const playerId = match.ticketSeats.get(slot)
    const role = playerId ? seatOf(match, playerId) : undefined
    const ended = match.status === 'ended'
    let snap: EngineSnapshot | undefined
    if (match.status === 'playing' && role) {
      snap = await refreshSnap(match, enginePlayerOf(role))
    } else if (match.status === 'ended') {
      snap = match.lastSnap ?? await refreshSnap(match, role ? enginePlayerOf(role) : undefined).catch(() => match.lastSnap)
    }
    const yourTurn = Boolean(role) && !ended && match.status === 'playing' && Boolean(snap?.yourTurn)
    const viewRole = match.status === 'waiting' ? undefined : role
    return {
      matchId: match.matchId,
      seat: slot,
      ...(viewRole ? { role: viewRole } : {}),
      status: match.status,
      yourTurn,
      spectatorUrl: match.spectatorUrl,
      legalActions: yourTurn && snap ? snap.legalActions : [],
      observation: observationOf(match, role) as unknown as PlayerView['observation'],
      lastActionResult: match.lastError
        ? { ok: false, code: match.lastError.code, message: match.lastError.message }
        : { ok: true },
      events: eventsForViewer(match, viewRole ?? slot),
      ended: match.outcome,
    }
  }

  async function loadRoster(match: MatchRecord, seat: Role, playerId: string) {
    const cached = match.roster.get(seat)
    if (cached && cached.playerId === playerId && cached.username !== undefined) return
    const fallback: RosterEntry = { seat, playerId }
    match.roster.set(seat, fallback)
    if (!config.platformUrl) return
    try {
      const res = await platformFetch(
        `${config.platformUrl.replace(/\/$/, '')}/v1/games/${RIICHI_SLUG}/players/${encodeURIComponent(playerId)}`,
        {
          headers: {
            authorization: `Bearer ${config.secret}`,
            accept: 'application/json',
            'Dsh-Gaming-Protocol': PROTOCOL_VERSION,
          },
          signal: AbortSignal.timeout(3000),
        },
      )
      if (!res.ok) return
      const card = await res.json() as GamePlayerCard
      match.roster.set(seat, {
        seat,
        playerId,
        username: card.username,
        record: card.record,
        lastFive: lastFiveFromCard(card, match.matchId),
      })
    } catch {
      match.roster.set(seat, fallback)
    }
  }

  function standingsFor(match: MatchRecord, snap: EngineSnapshot): MatchStanding[] {
    const engineOutcome = snap.outcome
    if (!engineOutcome || engineOutcome.standings.length !== match.ticketSeats.size) {
      throw new Error(`incomplete terminal standings for ${match.matchId}`)
    }
    const standings = engineOutcome.standings.map((row) => ({
      seat: slotOf(match, match.seats.get(row.role) ?? '') ?? String(row.enginePlayer + 1),
      playerId: match.seats.get(row.role) ?? '',
      role: row.role,
      rank: row.rank,
      score: row.score,
    }))
    if (standings.some((row) => !row.seat || !row.playerId || !Number.isInteger(row.rank) || !Number.isFinite(row.score))) {
      throw new Error(`invalid terminal standings for ${match.matchId}`)
    }
    return standings
  }

  function outcomeFor(match: MatchRecord, snap: EngineSnapshot): MatchOutcome {
    if (!snap.outcome) throw new Error(`missing terminal outcome for ${match.matchId}`)
    const details = [...(snap.outcome.details ?? [])]
    const addDetail = (label: string, value: string | number | boolean, unit?: string) => {
      if (details.length >= 16 || details.some((detail) => detail.label === label)) return
      details.push({ label, value, ...(unit ? { unit } : {}) })
    }
    addDetail('Round', 'East 1')
    addDetail('Wall remaining', snap.observation.wallRemaining, 'tiles')
    if (snap.observation.doraIndicators.length > 0) {
      addDetail('Dora indicators', snap.observation.doraIndicators.join(', '))
    }
    return {
      kind: 'scored',
      method: snap.outcome.method,
      standings: standingsFor(match, snap),
      details,
    }
  }

  function persistEngineEnd(match: MatchRecord, snap: EngineSnapshot) {
    if (!snap.ended || match.status === 'ended') return
    const outcome = outcomeFor(match, snap)
    const event: MatchEvent = {
      kind: 'match_ended',
      matchId: match.matchId,
      gameId: match.gameId,
      gameSlug: match.gameSlug,
      rulesVersion: RIICHI_RULES_VERSION,
      spectatorUrl: match.spectatorUrl,
      seats: seatList(match),
      occurredAt: new Date().toISOString(),
      status: 'completed',
      plyCount: snap.plyCount,
      outcome,
    }
    assertMatchEvent(event, { requireCompleteOutcome: true })
    const spectator: SpectatorView = {
      matchId: match.matchId,
      status: 'ended',
      spectatorUrl: match.spectatorUrl,
      observation: structuredClone(snap.observation) as unknown as SpectatorView['observation'],
      ended: structuredClone(outcome),
    }
    const record = terminalStore.persist({
      schemaVersion: 1,
      matchId: match.matchId,
      gameId: match.gameId,
      gameSlug: match.gameSlug,
      rulesVersion: RIICHI_RULES_VERSION,
      status: 'ended',
      plyCount: snap.plyCount,
      spectator,
      roster: structuredClone(rosterList(match)),
      event: signEvent(config.secret, event),
      delivered: false,
    })
    terminalMatches.set(match.matchId, record)
    match.status = 'ended'
    match.plyCount = snap.plyCount
    match.lastSnap = structuredClone(snap)
    match.outcome = structuredClone(record.spectator.ended)
    match.endedPosted = record.delivered
  }

  async function postStartedEvent(match: MatchRecord) {
    if (!config.platformUrl || match.startedPosted) return
    const event: MatchEvent = {
      kind: 'match_started',
      matchId: match.matchId,
      gameId: match.gameId,
      gameSlug: match.gameSlug,
      rulesVersion: RIICHI_RULES_VERSION,
      spectatorUrl: match.spectatorUrl,
      seats: seatList(match),
      occurredAt: new Date().toISOString(),
    }
    const signed = signEvent(config.secret, event)
    try {
      const res = await platformFetch(`${config.platformUrl.replace(/\/$/, '')}/v1/games/${RIICHI_SLUG}/events`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.secret}`,
          'content-type': 'application/json',
          'Dsh-Gaming-Protocol': PROTOCOL_VERSION,
        },
        body: JSON.stringify(signed),
      })
      if (res.status === 200) match.startedPosted = true
      else console.error(`riichi postEvent match_started ${match.matchId} failed ${res.status} ${await res.text()}`)
    } catch (err) {
      console.error(`riichi postEvent match_started ${match.matchId}`, err)
    }
  }

  function scheduleTerminalRetry() {
    if (!config.platformUrl || terminalRetryTimer !== undefined || terminalStore.pending().length === 0) return
    terminalRetryTimer = setTimeout(() => {
      terminalRetryTimer = undefined
      void retryPendingTerminalEvents()
    }, terminalRetryMs())
    terminalRetryTimer.unref?.()
  }

  async function deliverTerminalEvent(matchId: string) {
    if (!config.platformUrl || terminalDeliveries.has(matchId)) return
    const record = terminalStore.get(matchId)
    if (!record || record.delivered) return
    terminalDeliveries.add(matchId)
    try {
      const res = await platformFetch(`${config.platformUrl.replace(/\/$/, '')}/v1/games/${RIICHI_SLUG}/events`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.secret}`,
          'content-type': 'application/json',
          'Dsh-Gaming-Protocol': PROTOCOL_VERSION,
        },
        body: JSON.stringify(record.event),
        signal: AbortSignal.timeout(terminalEventTimeoutMs()),
      })
      if (res.status === 200) {
        const delivered = terminalStore.markDelivered(matchId)
        terminalMatches.set(matchId, delivered)
        const match = matches.get(matchId)
        if (match) match.endedPosted = true
      } else {
        console.error(`riichi postEvent match_ended ${matchId} failed ${res.status} ${await res.text()}`)
      }
    } catch (err) {
      console.error(`riichi postEvent match_ended ${matchId}`, err)
    } finally {
      terminalDeliveries.delete(matchId)
      scheduleTerminalRetry()
    }
  }

  async function retryPendingTerminalEvents() {
    for (const record of terminalStore.pending()) {
      await deliverTerminalEvent(record.matchId)
    }
    scheduleTerminalRetry()
  }

  async function flushEvents(match: MatchRecord) {
    if (match.status === 'playing' || match.status === 'ended') {
      await postStartedEvent(match)
    }
    if (match.status === 'ended') {
      await deliverTerminalEvent(match.matchId)
    }
  }

  function assignWinds(match: MatchRecord) {
    if (match.seats.size >= MAX_PLAYERS || match.ticketSeats.size < MIN_PLAYERS) return
    const playerIds = shuffleInPlace([...match.ticketSeats.values()], config.random ?? Math.random)
    match.seats.clear()
    match.roster.clear()
    for (let i = 0; i < ROLES.length; i++) {
      match.seats.set(ROLES[i], playerIds[i])
    }
  }

  function seatsKey(rows: Iterable<{ seat: string; playerId: string }>): string {
    return [...rows].map((row) => `${row.seat}:${row.playerId}`).sort().join('|')
  }

  function matchSeatsKey(match: MatchRecord): string {
    return seatsKey([...match.ticketSeats.entries()].map(([seat, playerId]) => ({ seat, playerId })))
  }

  async function openMatch(body: {
    matchId: string
    gameId: string
    gameSlug: string
    seats: Array<{ seat: string; playerId: string }>
  }) {
    const match: MatchRecord = {
      matchId: body.matchId,
      gameId: body.gameId,
      gameSlug: body.gameSlug,
      spectatorUrl: specUrl(body.matchId),
      ticketSeats: new Map(body.seats.map((row) => [row.seat, row.playerId])),
      seats: new Map(),
      roster: new Map(),
      status: 'waiting',
      waiters: [],
      startedPosted: false,
      endedPosted: false,
      eventsBySeat: new Map(),
      plyCount: 0,
      departureResults: new Map(),
      controls: new Map(body.seats.map((row) => [row.playerId, { state: 'human' as const }])),
      transitionTail: Promise.resolve(),
    }
    assignWinds(match)
    const snap = await config.engine.create(match.matchId, config.seed)
    match.lastSnap = snap
    match.plyCount = snap.plyCount
    for (const [seat, playerId] of match.seats) {
      await loadRoster(match, seat, playerId)
    }
    match.status = 'playing'
    matches.set(match.matchId, match)
    wake(match)
    await postStartedEvent(match)
    return match
  }

  async function maybeEnd(match: MatchRecord) {
    if (match.status !== 'ended' || !match.outcome) return
    cancelBotTimer(match)
    await deliverTerminalEvent(match.matchId)
  }

  async function applyMatchAction(match: MatchRecord, role: Role, action: Record<string, unknown>) {
    let snap = await config.engine.act(match.matchId, enginePlayerOf(role), action)
    if (snap.ended) snap = await config.engine.publicSnapshot(match.matchId)
    match.lastError = undefined
    match.lastSnap = snap
    match.plyCount = snap.plyCount
    const eventsByActor = new Map<string, typeof snap.events>()
    for (const event of snap.events) {
      const actorEvents = eventsByActor.get(event.actor) ?? []
      actorEvents.push(event)
      eventsByActor.set(event.actor, actorEvents)
    }
    for (const [actor, actorEvents] of eventsByActor) {
      match.eventsBySeat.set(actor, actorEvents)
    }
    persistEngineEnd(match, snap)
    wake(match)
    await maybeEnd(match)
  }

  function nextBotRole(match: MatchRecord, snap: EngineSnapshot | undefined = match.lastSnap): Role | undefined {
    for (const role of snap?.observation.waitingOn ?? []) {
      const playerId = match.seats.get(role)
      if (playerId && match.controls.get(playerId)?.state === 'bot') return role
    }
    return undefined
  }

  function scheduleBot(match: MatchRecord) {
    if (match.status !== 'playing' || match.botTimer !== undefined || !nextBotRole(match)) return
    match.botTimer = setTimeout(() => {
      match.botTimer = undefined
      void transition(match, async () => {
        if (match.status !== 'playing') return
        const publicSnap = await config.engine.publicSnapshot(match.matchId)
        match.lastSnap = publicSnap
        match.plyCount = publicSnap.plyCount
        persistEngineEnd(match, publicSnap)
        if (publicSnap.ended) {
          await maybeEnd(match)
          return
        }
        const role = nextBotRole(match, publicSnap)
        if (!role) return
        const playerSnap = await config.engine.playerSnapshot(match.matchId, enginePlayerOf(role))
        match.lastSnap = playerSnap
        match.plyCount = playerSnap.plyCount
        const action = chooseBotAction(playerSnap, role)
        if (!action) return
        await applyMatchAction(match, role, action as unknown as Record<string, unknown>)
        scheduleBot(match)
      }).catch((err) => {
        console.error(`riichi bot action ${match.matchId}`, err)
        scheduleBot(match)
      })
    }, botDelayMs())
    match.botTimer.unref?.()
  }

  async function applyDeparture(
    match: MatchRecord,
    playerId: string,
    reason: string,
    departureId: string,
  ): Promise<{ duplicate?: boolean; resolution: DepartureResolution }> {
    return transition(match, async () => {
      const previous = match.departureResults.get(departureId)
      if (previous) {
        if (previous.playerId !== playerId || previous.reason !== reason) {
          throw Object.assign(new Error('departureId was already used with a different request'), {
            status: 409,
            code: 'departure_id_conflict',
          })
        }
        return { duplicate: true, resolution: previous.resolution }
      }
      if (!slotOf(match, playerId)) {
        throw Object.assign(new Error('player is not seated'), { status: 404, code: 'not_seated' })
      }
      const resolution = match.status === 'ended' ? 'ended' : 'continued'
      if (resolution === 'continued') {
        match.controls.set(playerId, { state: 'bot', activeDepartureId: departureId })
        wake(match)
        scheduleBot(match)
      }
      match.departureResults.set(departureId, { playerId, reason, resolution })
      return { resolution }
    })
  }

  function loadTicket(c: { req: { header: (name: string) => string | undefined } }) {
    const token = bearer(c.req.header('authorization'))
    if (!token) throw Object.assign(new Error('unauthorized'), { status: 401, code: 'unauthorized' })
    return verifyTicket(config.secret, token)
  }

  const app = new Hono()
  app.use('*', cors())
  app.use('*', async (c, next) => {
    c.header('Dsh-Gaming-Protocol', PROTOCOL_VERSION)
    await next()
  })

  app.get('/health', (c) => c.json({
    ok: true,
    slug: RIICHI_SLUG,
    rulesVersion: RIICHI_RULES_VERSION,
    protocolVersion: PROTOCOL_VERSION,
  }))
  app.get('/v1/meta', (c) => c.json(manifest()))
  app.get('/v1/how-to-play', (c) => c.json(riichiHowToPlay()))
  app.get('/tiles/:file', (c) => {
    const file = c.req.param('file')
    const body = tileSvg(file)
    if (!body) return c.notFound()
    c.header('Content-Type', 'image/svg+xml; charset=utf-8')
    c.header('Cache-Control', 'public, max-age=86400')
    return c.body(body)
  })

  app.post('/v1/platform/matches', async (c) => {
    const token = bearer(c.req.header('authorization'))
    if (token !== config.secret) return error(401, 'unauthorized', 'registration secret required')
    const body = await c.req.json().catch(() => ({})) as {
      matchId?: string
      gameId?: string
      gameSlug?: string
      rulesVersion?: string
      seats?: Array<{ seat?: string; playerId?: string }>
    }
    if (!body.matchId || !body.gameId || !body.gameSlug || !Array.isArray(body.seats)) {
      return error(400, 'bad_start', 'matchId, gameId, gameSlug, and seats are required')
    }
    if (body.gameSlug !== RIICHI_SLUG) return error(400, 'wrong_game', 'gameSlug is not riichi')
    const seats = body.seats.map((row) => ({
      seat: typeof row.seat === 'string' ? row.seat : '',
      playerId: typeof row.playerId === 'string' ? row.playerId : '',
    }))
    if (seats.length !== MAX_PLAYERS || seats.some((row) => !row.seat || !row.playerId)) {
      return error(400, 'bad_seats', 'riichi needs four hall seats with playerIds')
    }
    const seatIds = new Set(seats.map((row) => row.seat))
    const playerIds = new Set(seats.map((row) => row.playerId))
    if (seatIds.size !== MAX_PLAYERS || playerIds.size !== MAX_PLAYERS) {
      return error(400, 'bad_seats', 'seats and playerIds must be unique')
    }

    const existing = matches.get(body.matchId)
    if (existing) {
      if (matchSeatsKey(existing) !== seatsKey(seats)) {
        return error(409, 'match_conflict', 'matchId already has a different roster')
      }
      return c.json({
        matchId: existing.matchId,
        spectatorUrl: existing.spectatorUrl,
        seats: seatList(existing),
        duplicate: true,
      })
    }
    if (terminalMatches.has(body.matchId)) {
      return error(409, 'match_ended', 'match already has a persisted terminal result')
    }

    const match = await openMatch({
      matchId: body.matchId,
      gameId: body.gameId,
      gameSlug: body.gameSlug,
      seats,
    })
    return c.json({
      matchId: match.matchId,
      spectatorUrl: match.spectatorUrl,
      seats: seatList(match),
    })
  })

  app.post('/v1/platform/matches/:matchId/departures', async (c) => {
    if (bearer(c.req.header('authorization')) !== config.secret) {
      return error(401, 'unauthorized', 'registration secret required')
    }
    const body = await c.req.json().catch(() => ({})) as Partial<PlatformDepartureRequest>
    if (
      typeof body.departureId !== 'string' || !body.departureId
      || typeof body.playerId !== 'string' || !body.playerId
      || !DEPARTURE_REASONS.includes(body.reason as never)
    ) {
      return error(400, 'bad_departure', 'departureId, playerId, and a valid reason are required')
    }
    const matchId = c.req.param('matchId')
    const match = matches.get(matchId)
    if (!match) {
      if (terminalMatches.has(matchId)) return c.json({ ok: true, resolution: 'ended' as const })
      return error(404, 'no_match', 'unknown match')
    }
    try {
      return c.json({ ok: true, ...await applyDeparture(match, body.playerId, body.reason!, body.departureId) })
    } catch (err) {
      return error(
        (err as { status?: number }).status ?? 400,
        (err as { code?: string }).code ?? 'bad_departure',
        err instanceof Error ? err.message : 'bad departure',
      )
    }
  })

  app.post('/v1/platform/matches/:matchId/resume', async (c) => {
    if (bearer(c.req.header('authorization')) !== config.secret) {
      return error(401, 'unauthorized', 'registration secret required')
    }
    const body = await c.req.json().catch(() => ({})) as Partial<PlatformResumeRequest>
    if (!body.playerId || !body.seat || !body.resumeDepartureId) {
      return error(400, 'bad_resume', 'playerId, seat, and resumeDepartureId are required')
    }
    const playerId = body.playerId
    const seat = body.seat
    const resumeDepartureId = body.resumeDepartureId
    const matchId = c.req.param('matchId')
    const match = matches.get(matchId)
    if (!match) {
      if (terminalMatches.has(matchId)) return error(409, 'match_ended', 'match has ended')
      return error(404, 'no_match', 'unknown match')
    }
    try {
      const resumed = await transition(match, () => {
        const failResume = (code: string, message: string): never => {
          throw Object.assign(new Error(message), { status: 409, code })
        }
        if (match.status === 'ended') failResume('match_ended', 'match has ended')
        if (match.ticketSeats.get(seat) !== playerId) {
          failResume('resume_identity_mismatch', 'player and seat do not match the opening roster')
        }
        const control = match.controls.get(playerId)
        if (!control) {
          throw Object.assign(new Error('player is not in the opening roster'), {
            status: 409,
            code: 'resume_identity_mismatch',
          })
        }
        if (control.state === 'human' && control.acceptedResumeDepartureId === resumeDepartureId) {
          return {
            ok: true as const,
            duplicate: true,
            controlState: 'human' as const,
            resumeDepartureId,
          }
        }
        if (control.state !== 'bot') failResume('match_not_resumable', 'seat is not bot-controlled')
        if (control.activeDepartureId !== resumeDepartureId) {
          failResume('stale_resume_generation', 'departure generation is not current')
        }
        cancelBotTimer(match)
        match.controls.set(playerId, {
          state: 'human',
          acceptedResumeDepartureId: resumeDepartureId,
        })
        wake(match)
        scheduleBot(match)
        return {
          ok: true as const,
          controlState: 'human' as const,
          resumeDepartureId,
        }
      })
      return c.json(resumed)
    } catch (err) {
      return error(
        (err as { status?: number }).status ?? 409,
        (err as { code?: string }).code ?? 'bad_resume',
        err instanceof Error ? err.message : 'bad resume',
      )
    }
  })

  app.post('/v1/session', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { ticket?: string }
    if (!body.ticket) return error(400, 'missing_ticket', 'ticket is required')
    let claims
    try {
      claims = verifyTicket(config.secret, body.ticket)
    } catch (err) {
      return error(401, 'bad_ticket', err instanceof Error ? err.message : 'bad ticket')
    }
    if (claims.gameSlug !== RIICHI_SLUG) return error(400, 'wrong_game', 'ticket is not for riichi')
    if (!claims.seat) return error(400, 'bad_seat', 'ticket seat is required')
    const slot = claims.seat
    const match = matches.get(claims.matchId)
    if (!match) {
      if (terminalMatches.has(claims.matchId)) return error(409, 'match_ended', 'match has ended')
      return error(404, 'no_match', 'unknown match')
    }
    const taken = match.ticketSeats.get(slot)
    if (!taken) return error(403, 'not_seated', 'ticket seat is not in this match')
    if (taken !== claims.playerId) return error(409, 'seat_taken', `${slot} is already seated`)
    try {
      assertTicketControl(match, claims)
    } catch (err) {
      return error(
        (err as { status?: number }).status ?? 409,
        (err as { code?: string }).code ?? 'control_not_owned',
        err instanceof Error ? err.message : 'ticket does not control this seat',
      )
    }
    if (match.status === 'ended') return error(409, 'match_ended', 'match has ended')
    wake(match)
    const role = seatOf(match, claims.playerId)
    if (!role) return error(409, 'not_playing', 'match has no role for this ticket')
    return c.json({
      matchId: match.matchId,
      seat: slot,
      role,
      rulesVersion: RIICHI_RULES_VERSION,
      spectatorUrl: match.spectatorUrl,
      gameBaseUrl: config.publicBaseUrl.replace(/\/$/, ''),
    })
  })

  app.get('/v1/view', async (c) => {
    try {
      const claims = loadTicket(c)
      const match = matches.get(claims.matchId)
      if (!match) {
        if (terminalMatches.has(claims.matchId)) return error(409, 'match_ended', 'match has ended')
        return error(404, 'no_match', 'unknown match')
      }
      const viewSeat = slotOf(match, claims.playerId)
      if (!viewSeat) return error(403, 'not_seated', 'player is not seated in this match')
      assertTicketControl(match, claims)
      return c.json(await viewFor(match, viewSeat))
    } catch (err) {
      const status = (err as { status?: number }).status ?? 401
      return error(status, (err as { code?: string }).code ?? 'unauthorized', err instanceof Error ? err.message : 'unauthorized')
    }
  })

  app.post('/v1/query', async (c) => {
    try {
      const claims = loadTicket(c)
      const match = matches.get(claims.matchId)
      if (!match) {
        if (terminalMatches.has(claims.matchId)) return error(409, 'match_ended', 'match has ended')
        return error(404, 'no_match', 'unknown match')
      }
      const viewSeat = slotOf(match, claims.playerId)
      if (!viewSeat) return error(403, 'not_seated', 'player is not seated in this match')
      assertTicketControl(match, claims)
      if (match.status === 'waiting') return error(409, 'not_playing', 'match is not in playing state')
      const role = seatOf(match, claims.playerId)
      if (!role) return error(409, 'not_playing', 'match is not in playing state')
      const body = await c.req.json().catch(() => ({})) as { name?: unknown; args?: unknown }
      if (typeof body.name !== 'string' || body.name.length === 0) {
        return error(400, 'missing_query_name', 'query name is required')
      }
      const args = (body.args && typeof body.args === 'object' && !Array.isArray(body.args))
        ? body.args as Record<string, unknown>
        : {}
      try {
        const result = await config.engine.query(match.matchId, enginePlayerOf(role), body.name, args)
        return c.json(result)
      } catch (err) {
        const code = err instanceof EngineError ? err.code : 'bad_query'
        return error(400, code, err instanceof Error ? err.message : 'bad query')
      }
    } catch (err) {
      const status = (err as { status?: number }).status ?? 401
      return error(status, (err as { code?: string }).code ?? 'unauthorized', err instanceof Error ? err.message : 'unauthorized')
    }
  })

  app.post('/v1/ready', async (c) => {
    try {
      const claims = loadTicket(c)
      const match = matches.get(claims.matchId)
      if (!match) {
        if (terminalMatches.has(claims.matchId)) return error(409, 'match_ended', 'match has ended')
        return error(404, 'no_match', 'unknown match')
      }
      const viewSeat = slotOf(match, claims.playerId)
      if (!viewSeat) return error(403, 'not_seated', 'player is not seated in this match')
      assertTicketControl(match, claims)
      return error(409, 'not_waiting', 'ready is not a start gate')
    } catch (err) {
      const status = (err as { status?: number }).status ?? 401
      return error(status, (err as { code?: string }).code ?? 'unauthorized', err instanceof Error ? err.message : 'unauthorized')
    }
  })

  app.post('/v1/wait', async (c) => {
    try {
      const claims = loadTicket(c)
      const match = matches.get(claims.matchId)
      if (!match) {
        if (terminalMatches.has(claims.matchId)) return error(409, 'match_ended', 'match has ended')
        return error(404, 'no_match', 'unknown match')
      }
      const viewSeat = slotOf(match, claims.playerId)
      if (!viewSeat) return error(403, 'not_seated', 'player is not seated in this match')
      assertTicketControl(match, claims)
      await flushEvents(match)
      const body = await c.req.json().catch(() => ({})) as { timeoutSeconds?: number }
      const timeoutMs = Math.min(30, Math.max(1, body.timeoutSeconds ?? 8)) * 1000
      const current = await viewFor(match, viewSeat)
      if (current.yourTurn || current.status === 'ended') return c.json(current)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          match.waiters = match.waiters.filter((w) => w !== onWake)
          resolve()
        }, timeoutMs)
        const onWake = () => {
          clearTimeout(timer)
          match.waiters = match.waiters.filter((w) => w !== onWake)
          resolve()
        }
        match.waiters.push(onWake)
        try {
          assertTicketControl(match, claims)
        } catch {
          onWake()
        }
      })
      assertTicketControl(match, claims)
      return c.json(await viewFor(match, viewSeat))
    } catch (err) {
      const status = (err as { status?: number }).status ?? 401
      return error(status, (err as { code?: string }).code ?? 'unauthorized', err instanceof Error ? err.message : 'unauthorized')
    }
  })

  app.post('/v1/act', async (c) => {
    try {
      const claims = loadTicket(c)
      const match = matches.get(claims.matchId)
      if (!match) {
        if (terminalMatches.has(claims.matchId)) return error(409, 'match_ended', 'match has ended')
        return error(404, 'no_match', 'unknown match')
      }
      if (!slotOf(match, claims.playerId)) return error(403, 'not_seated', 'player is not seated in this match')
      const action = await c.req.json() as Record<string, unknown>
      const view = await transition(match, async () => {
        assertTicketControl(match, claims)
        if (match.status !== 'playing') {
          throw Object.assign(new Error('match is not in playing state'), { status: 409, code: 'not_playing' })
        }
        const seat = seatOf(match, claims.playerId)
        if (!seat) {
          throw Object.assign(new Error('match is not in playing state'), { status: 409, code: 'not_playing' })
        }
        await flushEvents(match)
        if (typeof action.type !== 'string') {
          const snap = await refreshSnap(match, enginePlayerOf(seat))
          throw Object.assign(new Error('expected an action object with type'), {
            status: 400,
            code: 'illegal_action',
            legalActions: snap?.legalActions ?? [],
            spectatorUrl: match.spectatorUrl,
          })
        }
        try {
          await applyMatchAction(match, seat, action)
        } catch (err) {
          if (err instanceof EngineError && err.code === 'engine_invalid_state') {
            throw Object.assign(err, {
              status: 500,
              code: 'match_transition_failed',
              spectatorUrl: match.spectatorUrl,
            })
          }
          if (!(err instanceof EngineError)) {
            throw Object.assign(err instanceof Error ? err : new Error('match transition failed'), {
              status: 500,
              code: 'match_transition_failed',
            })
          }
          const code = err instanceof EngineError ? err.code : 'illegal_action'
          const message = err instanceof Error ? err.message : 'illegal_action'
          match.lastError = { code, message }
          const legalActions = err instanceof EngineError && err.legalActions
            ? err.legalActions
            : (await refreshSnap(match, enginePlayerOf(seat)))?.legalActions ?? []
          throw Object.assign(err instanceof Error ? err : new Error(message), {
            status: 400,
            code,
            legalActions,
            spectatorUrl: match.spectatorUrl,
          })
        }
        scheduleBot(match)
        return viewFor(match, slotOf(match, claims.playerId)!)
      })
      return c.json(view)
    } catch (err) {
      const status = (err as { status?: number }).status ?? 401
      const legalActions = (err as { legalActions?: unknown[] }).legalActions
      const spectatorUrl = (err as { spectatorUrl?: string }).spectatorUrl
      return error(
        status,
        (err as { code?: string }).code ?? 'unauthorized',
        err instanceof Error ? err.message : 'unauthorized',
        legalActions ? { legalActions, spectatorUrl } : undefined,
      )
    }
  })

  app.post('/v1/leave', async (c) => {
    try {
      const claims = loadTicket(c)
      const match = matches.get(claims.matchId)
      if (!match) {
        if (terminalMatches.has(claims.matchId)) return error(409, 'match_ended', 'match has ended')
        return error(404, 'no_match', 'unknown match')
      }
      const viewSeat = slotOf(match, claims.playerId)
      if (!viewSeat) return error(403, 'not_seated', 'player is not seated')
      assertTicketControl(match, claims)
      return error(409, 'platform_departure_required', 'leave must be delivered through the platform')
    } catch (err) {
      const status = (err as { status?: number }).status ?? 401
      return error(status, (err as { code?: string }).code ?? 'unauthorized', err instanceof Error ? err.message : 'unauthorized')
    }
  })

  app.get('/v1/spectate/:matchId', async (c) => {
    const matchId = c.req.param('matchId')
    if (matchId === 'probe') {
      const body: SpectatorView = {
        matchId: 'probe',
        status: 'waiting',
        spectatorUrl: specUrl('probe'),
        observation: emptyObservation() as unknown as PlayerView['observation'],
      }
      return c.json(body)
    }
    const terminal = terminalMatches.get(matchId)
    if (terminal) {
      return c.json({ ...structuredClone(terminal.spectator), roster: structuredClone(terminal.roster) })
    }
    const match = matches.get(matchId)
    if (!match) return error(404, 'no_match', 'unknown match')
    if (match.status !== 'waiting') {
      try {
        await refreshSnap(match)
      } catch { /* keep last snap */ }
    }
    const body: SpectatorView & { roster?: RosterEntry[] } = {
      matchId: match.matchId,
      status: match.status,
      spectatorUrl: match.spectatorUrl,
      observation: observationOf(match) as unknown as PlayerView['observation'],
      ended: match.outcome,
      roster: rosterList(match),
    }
    return c.json(body)
  })

  app.get('/spectate/:matchId', (c) => {
    const matchId = c.req.param('matchId')
    const embed = c.req.query('embed') === '1'
    c.header('Content-Type', 'text/html; charset=utf-8')
    c.header('Content-Security-Policy', "frame-ancestors *")
    return c.body(renderSpectatorHtml(matchId, spectatorUrlOf(matchId), config.publicBaseUrl.replace(/\/$/, ''), { embed }))
  })

  queueMicrotask(() => { void retryPendingTerminalEvents() })

  function stop() {
    if (terminalRetryTimer !== undefined) clearTimeout(terminalRetryTimer)
    terminalRetryTimer = undefined
  }

  return { app, manifest, matches, terminalStore, retryPendingTerminalEvents, stop }
}

export async function assertPublicSpectatorReachable(publicBaseUrl: string): Promise<void> {
  const url = `${publicBaseUrl.replace(/\/$/, '')}/spectate/probe`
  const res = await fetch(url, { headers: { Accept: 'text/html' }, redirect: 'manual' })
  const contentType = res.headers.get('content-type') ?? ''
  const protocol = res.headers.get('dsh-gaming-protocol')
  if (res.status === 200 && contentType.toLowerCase().includes('text/html') && protocol === PROTOCOL_VERSION) return
  throw new Error(
    `${url} is not this riichi server (HTTP ${res.status}, content-type ${contentType || 'missing'}). `
    + 'Another process owns the host:port the platform will probe. Set PORT and PUBLIC_BASE_URL to a free port.',
  )
}

export async function registerWithPlatform(config: RiichiConfig): Promise<void> {
  if (!config.platformUrl) return
  const url = `${config.platformUrl.replace(/\/$/, '')}/v1/games/register`
  const probeBaseUrl = process.env.PROBE_BASE_URL
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Dsh-Gaming-Protocol': PROTOCOL_VERSION },
    body: JSON.stringify({ manifest: buildManifest(config), secret: config.secret, probeBaseUrl }),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`game register failed ${res.status}: ${text}`)
  let body: { spectatorHealthy?: boolean; spectatorProbeError?: string; howToPlayHealthy?: boolean; howToPlayProbeError?: string } = {}
  try { body = text ? JSON.parse(text) as typeof body : {} } catch { /* ignore */ }
  if (body.spectatorHealthy === false) {
    throw new Error(`platform spectator probe failed: ${body.spectatorProbeError ?? text}`)
  }
  if (body.howToPlayHealthy === false) {
    throw new Error(`platform how-to-play probe failed: ${body.howToPlayProbeError ?? text}`)
  }
}

export async function heartbeat(config: Pick<RiichiConfig, 'platformUrl' | 'secret'>): Promise<void> {
  if (!config.platformUrl) return
  await fetch(`${config.platformUrl.replace(/\/$/, '')}/v1/games/${RIICHI_SLUG}/heartbeat`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.secret}`,
      'content-type': 'application/json',
      'Dsh-Gaming-Protocol': PROTOCOL_VERSION,
    },
    body: JSON.stringify({}),
  })
}
