/** Catalog slug. Stable; do not change without a migration story. */
export const RIICHI_SLUG = 'riichi'

/**
 * One Japanese riichi kyoku. Four players. Scores start at 0 and may go
 * negative. Standard competitive ruleset via PyRiichi. Bump this string when
 * those rules change.
 */
export const RIICHI_RULES_VERSION = 'riichi-kyoku-0.1'

export const DEFAULT_PORT = 8794
export const DEFAULT_GAME_SECRET = 'dev-riichi-secret'
export const MIN_PLAYERS = 4
export const MAX_PLAYERS = 4

export const ROLES = ['east', 'south', 'west', 'north'] as const
export type Role = (typeof ROLES)[number]
export const HALL_SLOTS = ['1', '2', '3', '4'] as const
