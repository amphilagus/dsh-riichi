import { RIICHI_RULES_VERSION, ROLES, type Role } from './version.ts'

export type RiichiAct =
  | { type: 'discard'; tile: string }
  | { type: 'chi'; tile: string; sequence: string[] }
  | { type: 'pon' }
  | { type: 'kan'; tile?: string }
  | { type: 'declare_ankan'; tile: string }
  | { type: 'declare_riichi'; tile: string }
  | { type: 'tsumo' }
  | { type: 'ron' }
  | { type: 'pass' }
  | { type: 'declare_kyuushu_kyuuhai' }

export interface RiichiMeld {
  type: string
  tiles: string[]
  calledTile: string | null
  calledFrom: number | null
  concealed: boolean
}

export interface RiichiPlayerPublic {
  role: Role
  tileCount: number
  melds: RiichiMeld[]
  discards: string[]
  riichi: boolean
  hand?: string[]
  drawn?: string | null
}

export interface RiichiObservation {
  kind: 'riichi'
  rulesVersion: string
  roundWind: 'east'
  roundNumber: number
  honba: number
  riichiSticks: number
  dealer: Role
  wallRemaining: number
  doraIndicators: string[]
  scores: Record<Role, number>
  players: RiichiPlayerPublic[]
  lastAction: { type: string; tile?: string; role?: Role } | null
  waitingOn: Role[]
  kyokuEnded: boolean
}

export interface EngineOutcomeStanding {
  role: Role
  enginePlayer: number
  rank: number
  score: number
}

export interface EngineOutcome {
  kind: 'scored'
  method: string
  standings: EngineOutcomeStanding[]
  details?: Array<{
    label: string
    value: string | number | boolean
    unit?: string
  }>
}

export interface EnginePlyEvent {
  ply: number
  actor: string
  kind: string
  text: string
  data?: Record<string, unknown>
}

export interface EngineSnapshot {
  observation: RiichiObservation
  legalActions: RiichiAct[]
  yourTurn: boolean
  ended: boolean
  plyCount: number
  scores: number[]
  events: EnginePlyEvent[]
  outcome: EngineOutcome | null
}

export function emptyObservation(): RiichiObservation {
  const scores = { east: 0, south: 0, west: 0, north: 0 } as Record<Role, number>
  return {
    kind: 'riichi',
    rulesVersion: RIICHI_RULES_VERSION,
    roundWind: 'east',
    roundNumber: 1,
    honba: 0,
    riichiSticks: 0,
    dealer: 'east',
    wallRemaining: 69,
    doraIndicators: [],
    scores,
    players: ROLES.map((role) => ({
      role,
      tileCount: 0,
      melds: [],
      discards: [],
      riichi: false,
    })),
    lastAction: null,
    waitingOn: [],
    kyokuEnded: false,
  }
}
