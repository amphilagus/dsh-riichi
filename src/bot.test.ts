import assert from 'node:assert/strict'
import test from 'node:test'
import { chooseBotAction } from './bot.ts'
import { emptyObservation, type EngineSnapshot, type RiichiAct } from './types.ts'

function snapshot(legalActions: RiichiAct[], hand: string[], drawn: string | null = null): EngineSnapshot {
  const observation = emptyObservation()
  observation.players[0] = {
    ...observation.players[0]!,
    tileCount: hand.length,
    hand,
    drawn,
  }
  return {
    observation,
    legalActions,
    yourTurn: legalActions.length > 0,
    ended: false,
    plyCount: 0,
    scores: [0, 0, 0, 0],
    events: [],
    outcome: null,
  }
}

test('bot always accepts a win and prefers tsumo', () => {
  const snap = snapshot([{ type: 'ron' }, { type: 'tsumo' }, { type: 'pass' }], [])
  assert.deepEqual(chooseBotAction(snap, 'east'), { type: 'tsumo' })
  assert.deepEqual(chooseBotAction(snapshot([{ type: 'ron' }, { type: 'pass' }], []), 'east'), { type: 'ron' })
})

test('bot declares riichi and discards the weakest candidate', () => {
  const hand = ['1z', '3m', '4m', '5m', '2p', '3p', '4p', '6s', '7s', '8s', '9s', '9s', '2z', '2z']
  const snap = snapshot([
    { type: 'discard', tile: '1z' },
    { type: 'declare_riichi', tile: '3m' },
    { type: 'declare_riichi', tile: '1z' },
  ], hand)
  assert.deepEqual(chooseBotAction(snap, 'east'), { type: 'declare_riichi', tile: '1z' })
})

test('bot passes call windows instead of chi pon or kan', () => {
  const snap = snapshot([
    { type: 'chi', tile: '3m', sequence: ['1m', '2m'] },
    { type: 'pon' },
    { type: 'kan' },
    { type: 'pass' },
  ], ['1m', '2m', '3m'])
  assert.deepEqual(chooseBotAction(snap, 'east'), { type: 'pass' })
})

test('bot discards isolated honors before connected suited tiles and terminals', () => {
  const hand = ['1z', '1m', '2m', '3m', '5p', '6p', '7p', '3s', '4s', '5s', '7s', '8s', '9s', '9m']
  const snap = snapshot([
    { type: 'discard', tile: '2m' },
    { type: 'discard', tile: '1m' },
    { type: 'discard', tile: '1z' },
  ], hand)
  assert.deepEqual(chooseBotAction(snap, 'east'), { type: 'discard', tile: '1z' })
})

test('bot preserves a red five when the regular five is equally connected', () => {
  const hand = ['4m', '5m', 'r5m', '6m']
  const snap = snapshot([
    { type: 'discard', tile: 'r5m' },
    { type: 'discard', tile: '5m' },
  ], hand)
  assert.deepEqual(chooseBotAction(snap, 'east'), { type: 'discard', tile: '5m' })
})

test('bot uses tsumogiri then stable MPSZ order to break equal scores', () => {
  const drawn = snapshot([
    { type: 'discard', tile: '1z' },
    { type: 'discard', tile: '2z' },
  ], ['1z', '2z'], '2z')
  assert.deepEqual(chooseBotAction(drawn, 'east'), { type: 'discard', tile: '2z' })

  const stable = snapshot([
    { type: 'discard', tile: '2z' },
    { type: 'discard', tile: '1z' },
  ], ['1z', '2z'])
  assert.deepEqual(chooseBotAction(stable, 'east'), { type: 'discard', tile: '1z' })
})
