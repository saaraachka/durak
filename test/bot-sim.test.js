// Plays many seeded all-bot games through the real engine and checks that
// every bot move is legal, no card is ever lost or duplicated, and every game
// ends. Set BOT_SIM_GAMES=2000 for a longer soak.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededRng, makeDeck } from '../js/game/cards.js';
import { createGame, addPlayer, startGame, act, pending, setSetting, timeout } from '../js/game/engine.js';
import { chooseBotAction } from '../js/bot/bot.js';

const GAMES = Number(process.env.BOT_SIM_GAMES) || 400;

function allCards(s) {
  return [...s.deck, ...Object.values(s.hands).flat(), ...s.table.flatMap((x) => [x.a, x.d]).filter(Boolean)];
}

test(`${GAMES} bot games end with every card accounted for`, () => {
  const stats = { draws: 0, transfers: 0, takes: 0, timeouts: 0 };
  for (let g = 0; g < GAMES; g++) {
    const rng = seededRng(1000 + g);
    const n = 2 + (g % 5);
    let s = createGame();
    for (let i = 1; i <= n; i++) s = addPlayer(s, { id: `b${i}`, name: `B${i}`, bot: 'normal' });
    s = setSetting(s, 'transfer', g % 2 === 0);
    s = setSetting(s, 'fullDeck', g % 3 === 0);
    s = startGame(s, rng).state;
    const total = makeDeck(s.settings.fullDeck).length;
    let steps = 0;
    while (s.phase === 'playing') {
      assert.ok(++steps < 5000, `game ${g} did not end`);
      const p = pending(s);
      assert.ok(p, 'playing but nothing pending');
      // Occasionally let the clock run out instead, to exercise timeouts.
      if (rng() < 0.03) {
        s = timeout(s);
        stats.timeouts++;
      } else {
        const pid = p.actors[Math.floor(rng() * p.actors.length)];
        assert.ok(pid, `nobody to act (${p.kind})`);
        const a = chooseBotAction(s, pid);
        assert.ok(a, `bot ${pid} had no move in ${p.kind}`);
        const r = act(s, pid, a);
        assert.equal(r.ok, true, `game ${g}: ${pid} ${JSON.stringify(a)} -> ${r.error}`);
        if (a.type === 'transfer') stats.transfers++;
        if (a.type === 'take') stats.takes++;
        s = r.state;
      }
      const cards = allCards(s);
      assert.equal(cards.length + s.discard, total, `game ${g}: card count`);
      assert.equal(new Set(cards).size, cards.length, `game ${g}: duplicate card`);
      for (const x of s.table) assert.ok(x.a);
      if (s.phase === 'playing') assert.notEqual(s.attacker, s.defender);
    }
    if (s.durak === null) stats.draws++;
  }
  assert.ok(stats.transfers > 0, 'bots never transferred');
  assert.ok(stats.takes > 0, 'bots never took');
});
