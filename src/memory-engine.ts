import type { EngineClient } from './engine-client.ts'
import { EngineError } from './engine-client.ts'
import { emptyObservation, type EngineSnapshot, type RiichiAct, type RiichiObservation } from './types.ts'
import { ROLES, type Role } from './version.ts'

function hand(n: number, offset: number): string[] {
  const tiles = ['1m', '2m', '3m', '4m', '5m', '6m', '7m', '8m', '9m', '1p', '2p', '3p', '4p', '5p']
  return Array.from({ length: n }, (_, i) => tiles[(offset + i) % tiles.length])
}

interface MemMatch {
  ply: number
  ended: boolean
  waiting: number[]
  discards: string[][]
  log: Array<{ ply: number; role: Role; kind: string; tile?: string; text: string; data: Record<string, unknown> }>
}

export class MemoryEngineClient implements EngineClient {
  private readonly matches = new Map<string, MemMatch>()

  constructor(private readonly options: { maxPly?: number } = {}) {}

  private get(matchId: string): MemMatch {
    const match = this.matches.get(matchId)
    if (!match) throw new EngineError('no_match', 'unknown match')
    return match
  }

  private obs(match: MemMatch, viewer: number | null): RiichiObservation {
    const base = emptyObservation()
    const players = ROLES.map((role, i) => {
      const tileCount = i === 0 ? 14 - (match.discards[i].length) : 13
      const reveal = viewer === null || viewer === i
      return {
        role,
        tileCount,
        melds: [],
        discards: match.discards[i],
        riichi: false,
        ...(reveal ? { hand: hand(tileCount, i), drawn: null as string | null } : {}),
      }
    })
    const last = match.discards[0][match.discards[0].length - 1]
    return {
      ...base,
      wallRemaining: Math.max(0, 69 - match.ply),
      players,
      lastAction: last ? { type: 'discard', tile: last, role: 'east' as Role } : null,
      waitingOn: match.waiting.map((p) => ROLES[p]),
      kyokuEnded: match.ended,
    }
  }

  private finishIfNeeded(match: MemMatch) {
    if (this.options.maxPly !== undefined && match.ply >= this.options.maxPly) {
      match.ended = true
      match.waiting = []
    }
  }

  private snap(matchId: string, player: number | null): EngineSnapshot {
    const match = this.get(matchId)
    const yourTurn = player !== null && match.waiting.includes(player) && !match.ended
    const legal: RiichiAct[] = []
    if (yourTurn) {
      if (match.waiting.length > 1 && player !== 0) legal.push({ type: 'pass' })
      else legal.push({ type: 'discard', tile: '1m' })
    }
    return {
      observation: this.obs(match, player),
      legalActions: legal,
      yourTurn,
      ended: match.ended,
      plyCount: match.ply,
      scores: [0, 0, 0, 0],
      events: [],
      outcome: match.ended ? {
        kind: 'scored',
        method: 'Ply-limit score settlement',
        standings: ROLES.map((role, i) => ({ role, enginePlayer: i, rank: 1, score: 0 })),
        details: [{ label: 'End condition', value: 'test ply limit' }],
      } : null,
    }
  }

  async create(matchId: string, _seed?: number): Promise<EngineSnapshot> {
    this.matches.set(matchId, {
      ply: 0,
      ended: false,
      waiting: [0],
      discards: [[], [], [], []],
      log: [],
    })
    return this.snap(matchId, 0)
  }

  async playerSnapshot(matchId: string, player: number): Promise<EngineSnapshot> {
    return this.snap(matchId, player)
  }

  async publicSnapshot(matchId: string): Promise<EngineSnapshot> {
    return this.snap(matchId, null)
  }

  async act(matchId: string, player: number, action: RiichiAct | Record<string, unknown>): Promise<EngineSnapshot> {
    const match = this.get(matchId)
    if (match.ended) throw new EngineError('game_over', 'kyoku already ended', [])
    if (!match.waiting.includes(player)) {
      throw new EngineError('not_your_turn', 'this seat may not act now', [])
    }
    const type = typeof action.type === 'string' ? action.type : ''
    if (type === 'pass' && match.waiting.length > 1) {
      match.waiting = match.waiting.filter((p) => p !== player)
      if (match.waiting.length === 0) match.waiting = [(player + 1) % 4]
      match.ply += 1
      match.log.push({
        ply: match.ply,
        role: ROLES[player]!,
        kind: 'pass',
        text: `${ROLES[player]} passed`,
        data: {},
      })
      this.finishIfNeeded(match)
      return this.snap(matchId, player)
    }
    if (type !== 'discard') {
      throw new EngineError('illegal_action', `unknown action type ${type}`, this.snap(matchId, player).legalActions)
    }
    const tile = typeof (action as { tile?: unknown }).tile === 'string' ? (action as { tile: string }).tile : '1m'
    match.discards[player].push(tile)
    match.ply += 1
    match.waiting = [(player + 1) % 4]
    match.log.push({
      ply: match.ply,
      role: ROLES[player]!,
      kind: 'discard',
      tile,
      text: `${ROLES[player]} discarded ${tile}`,
      data: { tile },
    })
    this.finishIfNeeded(match)
    return this.snap(matchId, player)
  }

  async query(matchId: string, player: number, name: string, args: Record<string, unknown>) {
    const match = this.get(matchId)
    if (name === 'table') {
      const obs = this.obs(match, player)
      return {
        ok: true as const,
        name,
        result: {
          dealer: 'east',
          wallRemaining: obs.wallRemaining,
          honba: 0,
          riichiSticks: 0,
          doraIndicators: [] as string[],
          waitingOn: obs.waitingOn,
          lastAction: obs.lastAction,
          lastDiscard: obs.lastAction?.type === 'discard'
            ? { role: obs.lastAction.role, tile: obs.lastAction.tile }
            : null,
          kyokuEnded: obs.kyokuEnded,
          players: ROLES.map((role, i) => ({
            role,
            riichi: false,
            score: 0,
            tileCount: obs.players[i]!.tileCount,
            discards: match.discards[i],
            melds: [] as unknown[],
            kans: [] as unknown[],
            tenpai: i === player
              ? { hidden: false, winning: false, tenpai: false, furiten: false, waits: [], discardsToTenpai: [] }
              : { hidden: true },
          })),
        },
      }
    }
    if (name === 'recent') {
      const raw = args.limit
      let limit = 24
      if (raw !== undefined && raw !== null) {
        const n = typeof raw === 'number' ? raw : Number(raw)
        if (!Number.isFinite(n)) throw new EngineError('bad_query', 'limit must be a number')
        limit = Math.min(64, Math.max(1, Math.floor(n)))
      }
      return { ok: true as const, name, result: { actions: match.log.slice(-limit) } }
    }
    if (name !== 'tenpai_after_discard') throw new EngineError('unknown_query', `unknown query ${name}`)
    if (typeof args.tile !== 'string') throw new EngineError('bad_query', 'tile is required')
    return { ok: true as const, name, result: { tenpai: false, furiten: false, waits: [] } }
  }

  async destroy(matchId: string): Promise<void> {
    this.matches.delete(matchId)
  }
}
