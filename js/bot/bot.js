// A plain-heuristic Durak bot. Pure: reads the full game state (the table is
// the host and already has it) and returns one action or null.
//
// It plays like a sensible casual player: leads its cheapest card, beats with
// the cheapest card that works, saves trumps while the deck is still big, and
// only throws in cheap cards.

import { rankOf, suitOf, beats, cardValue } from '../game/cards.js';
import { pending, legalMoves, cheapest } from '../game/engine.js';

export function chooseBotAction(s, pid) {
  const p = pending(s);
  if (!p || !p.actors.includes(pid)) return null;
  const L = legalMoves(s, pid);
  const trump = s.trump;
  const val = (c) => cardValue(c, trump);
  const isTrump = (c) => suitOf(c) === trump;
  const late = s.deck.length <= 2;

  if (p.kind === 'lead') return { type: 'attack', card: pickLead(s, s.hands[pid]) };

  if (p.kind === 'defend') {
    // Perevodnoy: pass the attack on with a cheap card if we can.
    const tr = L.transfer.filter((c) => !isTrump(c) || late);
    if (tr.length) return { type: 'transfer', card: cheapest(s, tr) };

    // Plan cheapest covers for every open card, most valuable attack first.
    const open = s.table.map((x, i) => ({ ...x, i })).filter((x) => !x.d).sort((a, b) => val(b.a) - val(a.a));
    const used = new Set();
    const plan = [];
    for (const o of open) {
      const options = s.hands[pid].filter((c) => !used.has(c) && beats(o.a, c, trump)).sort((a, b) => val(a) - val(b));
      if (!options.length) return { type: 'take' };
      used.add(options[0]);
      plan.push({ card: options[0], target: o.i });
    }
    // Early on, don't burn high trumps on a pile of small cards.
    const spend = plan.filter((x) => isTrump(x.card) && rankOf(x.card) >= 12).length;
    if (!late && spend >= 2 && s.deck.length > 10) return { type: 'take' };
    return { type: 'defend', ...plan[0] };
  }

  // throw / pile-on: add cheap cards; trumps and high cards only late.
  const candidates = L.attack.filter((c) => late || (!isTrump(c) && rankOf(c) <= 11));
  if (candidates.length) return { type: 'attack', card: cheapest(s, candidates) };
  return { type: 'done' };
}

function pickLead(s, hand) {
  const trump = s.trump;
  const nonTrump = hand.filter((c) => suitOf(c) !== trump);
  const pool = nonTrump.length ? nonTrump : hand;
  // Prefer a low rank we hold more than one of (easy follow-up throw-ins).
  const counts = {};
  for (const c of pool) counts[rankOf(c)] = (counts[rankOf(c)] || 0) + 1;
  return pool.slice().sort((a, b) => {
    const pa = counts[rankOf(a)] > 1 ? -3 : 0;
    const pb = counts[rankOf(b)] > 1 ? -3 : 0;
    return cardValue(a, trump) + pa - (cardValue(b, trump) + pb);
  })[0];
}
