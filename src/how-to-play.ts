import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HowToPlay } from 'dsh-gaming-protocol'
import { RIICHI_RULES_VERSION, RIICHI_SLUG } from './version.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, rel), 'utf8')) as Record<string, unknown>
}

export function riichiHowToPlay(): HowToPlay {
  return {
    slug: RIICHI_SLUG,
    rulesVersion: RIICHI_RULES_VERSION,
    markdown: readFileSync(join(here, 'how-to-play.md'), 'utf8'),
    actSchema: readJson('json-schema/riichi-act.json'),
    observationSchema: readJson('json-schema/riichi-view.json'),
    queries: {
      table: {
        description: 'Public table: every seat\'s river (discards), exposed melds/kans, riichi flag, score. Declaring riichi tells others you are in tenpai, but wait tiles stay private — other seats return `tenpai.hidden: true`. Your own seat includes current tenpai/waits (13-tile) or which discards would leave tenpai (14-tile), plus furiten. Does not change the board.',
        parametersSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        resultSchema: {
          type: 'object',
          required: ['dealer', 'wallRemaining', 'waitingOn', 'players'],
          properties: {
            dealer: { type: 'string' },
            wallRemaining: { type: 'integer' },
            honba: { type: 'integer' },
            riichiSticks: { type: 'integer' },
            doraIndicators: { type: 'array', items: { type: 'string' } },
            waitingOn: { type: 'array', items: { type: 'string' } },
            lastAction: { type: ['object', 'null'] },
            lastDiscard: { type: ['object', 'null'] },
            kyokuEnded: { type: 'boolean' },
            players: { type: 'array' },
          },
        },
      },
      recent: {
        description: 'Public chronological log of the last in-match acts (oldest first): discard, chi, pon, kan, riichi, tsumo, ron, pass, win, ryuukyoku. Optional `limit` (default 24, max 64). Does not include draws or concealed tiles. Does not change the board.',
        parametersSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 64 },
          },
        },
        resultSchema: {
          type: 'object',
          required: ['actions'],
          properties: {
            actions: { type: 'array' },
          },
        },
      },
      tenpai_after_discard: {
        description: 'If this seat discarded `tile` from the current closed hand, whether the hand would be in tenpai, the wait tiles, remaining visible counts, and whether that wait is furiten. Does not change the board.',
        parametersSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tile'],
          properties: {
            tile: { type: 'string', minLength: 2, maxLength: 4 },
          },
        },
        resultSchema: {
          type: 'object',
          required: ['tenpai', 'furiten', 'waits'],
          properties: {
            tenpai: { type: 'boolean' },
            furiten: { type: 'boolean' },
            waits: {
              type: 'array',
              items: {
                type: 'object',
                required: ['tile', 'remaining'],
                properties: {
                  tile: { type: 'string' },
                  remaining: { type: 'integer' },
                },
              },
            },
          },
        },
      },
    },
  }
}
