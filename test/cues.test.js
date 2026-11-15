import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tableCues, phoneCues, ordinal } from '../js/audio/cues.js';

const base = { phase: 'playing', gameNumber: 1, players: [], you: 'p1', bout: 1, lastEvent: { seq: 1 } };

test('table: card played, bito, took, game over', () => {
  const ev = (e) => ({ ...base, lastEvent: { seq: 2, ...e } });
  assert.deepEqual(tableCues(base, ev({ type: 'defend' })).map((c) => c.sound), ['place']);
  assert.deepEqual(tableCues(base, ev({ type: 'beaten', out: [] })).map((c) => c.sound), ['roundWon']);
  assert.deepEqual(tableCues(base, ev({ type: 'took', out: ['p2'], gameOver: true })).map((c) => c.sound), ['draw', 'playerOut', 'roundOver']);
});

test('phone: flash when you must defend, once per bout', () => {
  const waiting = { ...base, pending: { kind: 'lead', actors: ['p2'] } };
  const defend = { ...base, pending: { kind: 'defend', actors: ['p1'] }, lastEvent: { seq: 2 } };
  const c = phoneCues(waiting, defend);
  assert.equal(c[0].sound, 'yourTurn');
  assert.equal(c[0].flashText, 'Defend!');
  assert.deepEqual(phoneCues(defend, { ...defend, lastEvent: { seq: 3 } }), []);
});

test('ordinals', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 22].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '22nd']);
});
