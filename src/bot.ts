import type { EngineSnapshot, RiichiAct } from './types.ts'
import type { Role } from './version.ts'

type TileParts = {
  normalized: string
  rank: number
  suit: string
  red: boolean
}

function tileParts(tile: string): TileParts | undefined {
  const red = tile.startsWith('r')
  const body = red ? tile.slice(1) : tile
  if (!/^[1-9][mps]$/.test(body) && !/^[1-7]z$/.test(body)) return undefined
  return {
    normalized: body,
    rank: Number(body[0]),
    suit: body[1]!,
    red,
  }
}

function tileOrder(tile: string): number {
  const parts = tileParts(tile)
  if (!parts) return Number.MAX_SAFE_INTEGER
  const suit = { m: 0, p: 1, s: 2, z: 3 }[parts.suit] ?? 4
  return suit * 10 + parts.rank
}

function keepScore(tile: string, hand: string[]): number {
  const parts = tileParts(tile)
  if (!parts) return Number.MAX_SAFE_INTEGER
  const normalized = hand.map((value) => tileParts(value)?.normalized ?? value)
  const counts = new Map<string, number>()
  for (const value of normalized) counts.set(value, (counts.get(value) ?? 0) + 1)

  let score = parts.suit === 'z'
    ? -2
    : parts.rank === 1 || parts.rank === 9
      ? -1
      : parts.rank >= 3 && parts.rank <= 7
        ? 1
        : 0
  score += Math.max(0, (counts.get(parts.normalized) ?? 0) - 1) * 4
  if (parts.suit !== 'z') {
    for (const delta of [-1, 1]) {
      score += (counts.get(`${parts.rank + delta}${parts.suit}`) ?? 0) * 3
    }
    for (const delta of [-2, 2]) {
      score += (counts.get(`${parts.rank + delta}${parts.suit}`) ?? 0)
    }
  }
  if (parts.red) score += 8
  return score
}

function chooseWeakest<T extends Extract<RiichiAct, { tile: string }>>(
  actions: T[],
  hand: string[],
  drawn: string | null | undefined,
): T | undefined {
  return [...actions].sort((a, b) => {
    const score = keepScore(a.tile, hand) - keepScore(b.tile, hand)
    if (score !== 0) return score
    const drawnTie = Number(b.tile === drawn) - Number(a.tile === drawn)
    if (drawnTie !== 0) return drawnTie
    const redTie = Number(tileParts(a.tile)?.red === true) - Number(tileParts(b.tile)?.red === true)
    if (redTie !== 0) return redTie
    return tileOrder(a.tile) - tileOrder(b.tile) || a.tile.localeCompare(b.tile)
  })[0]
}

/** Deterministic, conservative replacement policy for one riichi kyoku. */
export function chooseBotAction(snapshot: EngineSnapshot, role: Role): RiichiAct | undefined {
  const legal = snapshot.legalActions
  if (legal.length === 0) return undefined

  const tsumo = legal.find((action) => action.type === 'tsumo')
  if (tsumo) return tsumo
  const ron = legal.find((action) => action.type === 'ron')
  if (ron) return ron

  const player = snapshot.observation.players.find((row) => row.role === role)
  const hand = player?.hand ?? []
  const drawn = player?.drawn
  const riichi = legal.filter(
    (action): action is Extract<RiichiAct, { type: 'declare_riichi' }> => action.type === 'declare_riichi',
  )
  const riichiAction = chooseWeakest(riichi, hand, drawn)
  if (riichiAction) return riichiAction

  const pass = legal.find((action) => action.type === 'pass')
  if (pass) return pass

  const discards = legal.filter(
    (action): action is Extract<RiichiAct, { type: 'discard' }> => action.type === 'discard',
  )
  return chooseWeakest(discards, hand, drawn) ?? legal[0]
}
