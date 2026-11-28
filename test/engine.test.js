import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beats, makeDeck, seededRng, rankOf, suitOf } from '../js/game/cards.js';
import {
  createGame, addPlayer, startGame, act, pending, legalMoves, timeout, setSetting, publicView, playerView,
} from '../js/game/engine.js';

function lobby(n = 2, settings = {}) {
  let s = createGame();
  for (let i = 1; i <= n; i++) s = addPlayer(s, { id: `p${i}`, name: `P${i}` });
  for (const [k, v] of Object.entries(settings)) s = setSetting(s, k, v);
  return s;
}

/** A started game with hands, deck and trump set by hand. */
function rigged({ hands, deck = [], trump = 'H', attacker = 'p1', settings = {} }) {
  const n = Object.keys(hands).length;
  let s = startGame(lobby(n, settings), seededRng(1)).state;
  s.hands = JSON.parse(JSON.stringify(hands));
  s.deck = deck.slice();
  s.trump = trump;
  s.trumpCard = deck[0] || `6${trump}`;
  s.attacker = attacker;
  const i = s.order.indexOf(attacker);
  s.defender = s.order[(i + 1) % s.order.length];
  s.table = [];
  s.taking = false;
  s.done = {};
  s.limit = Math.min(6, s.hands[s.defender].length);
  return s;
}

const ok = (r) => { assert.equal(r.ok, true, r.error); return r.state; };

test('decks: 36 or 52 cards, all distinct', () => {
  assert.equal(new Set(makeDeck()).size, 36);
  assert.equal(new Set(makeDeck(true)).size, 52);
  assert.ok(makeDeck().every((c) => rankOf(c) >= 6));
});

test('beating: higher same suit, or any trump over a non-trump', () => {
  assert.ok(beats('7S', '9S', 'H'));
  assert.ok(!beats('9S', '7S', 'H'));
  assert.ok(!beats('7S', '14D', 'H'));
  assert.ok(beats('14S', '6H', 'H'));
  assert.ok(!beats('8H', '7H', 'H'));
  assert.ok(beats('8H', '12H', 'H'));
});

test('deal: six each, trump is the bottom card, lowest trump leads', () => {
  for (let seed = 1; seed < 60; seed++) {
    const s = startGame(lobby(4), seededRng(seed)).state;
    for (const p of s.order) assert.equal(s.hands[p].length, 6);
    assert.equal(s.deck.length, 36 - 24);
    assert.equal(s.deck[0], s.trumpCard);
    assert.equal(s.trump, suitOf(s.trumpCard));
    const trumps = s.order.flatMap((p) => s.hands[p].filter((c) => suitOf(c) === s.trump).map((c) => ({ p, r: rankOf(c) })));
    if (trumps.length) {
      const low = trumps.reduce((a, b) => (b.r < a.r ? b : a));
      assert.equal(s.attacker, low.p);
      assert.equal(s.firstLead.trump, true);
      assert.equal(rankOf(s.firstLead.card), low.r);
    }
    assert.equal(s.defender, s.order[(s.order.indexOf(s.attacker) + 1) % 4]);
  }
});

test('full deck deals from 52 cards', () => {
  const s = startGame(lobby(3, { fullDeck: true }), seededRng(3)).state;
  assert.equal(s.deck.length, 52 - 18);
});

test('six players with the short deck: trump comes from the last card dealt', () => {
  const s = startGame(lobby(6), seededRng(5)).state;
  assert.equal(s.deck.length, 0);
  assert.ok(s.hands.p6.includes(s.trumpCard));
  assert.equal(publicView(s).trumpOnTable, false);
});

test('only the attacker can lead; throw-ins must match a rank on the table', () => {
  let s = rigged({ hands: { p1: ['7S', '9C'], p2: ['8S', '10D', '11D'], p3: ['7D', '12C'] }, deck: ['6H', '13S'] });
  assert.match(act(s, 'p3', { type: 'attack', card: '7D' }).error, /Wait for P1/);
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  assert.match(act(s, 'p1', { type: 'attack', card: '9C' }).error, /rank that is already on the table/);
  s = ok(act(s, 'p3', { type: 'attack', card: '7D' })); // anyone may throw in
  assert.equal(s.table.length, 2);
});

test('defending: must beat; beaten bout goes to the discard and the defender attacks next', () => {
  let s = rigged({ hands: { p1: ['7S', '13C'], p2: ['8S', '6D'] }, deck: ['6H', '14S', '12S', '11S', '10S'] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  assert.match(act(s, 'p2', { type: 'defend', card: '6D', target: 0 }).error, /doesn't beat/);
  s = ok(act(s, 'p2', { type: 'defend', card: '8S', target: 0 }));
  // p1 has nothing to add, but the bout still waits for them to say Done.
  assert.equal(s.table.length, 1);
  assert.deepEqual(pending(s), { kind: 'throw', actors: ['p1'] });
  s = ok(act(s, 'p1', { type: 'done' }));
  assert.equal(s.table.length, 0);
  assert.equal(s.discard, 2);
  assert.equal(s.attacker, 'p2');
  assert.equal(s.defender, 'p1');
  // Refill: attacker first, defender last.
  assert.equal(s.hands.p1.length, 6);
  assert.equal(s.hands.p2.length, 1);
  assert.equal(s.deck.length, 0);
  assert.equal(s.lastEvent.type, 'beaten');
});

test('attackers with matching cards must say done before the bout closes', () => {
  let s = rigged({ hands: { p1: ['7S', '8C', '12D'], p2: ['8S', '9C', '10C'] }, deck: [] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  s = ok(act(s, 'p2', { type: 'defend', card: '8S', target: 0 }));
  assert.deepEqual(pending(s), { kind: 'throw', actors: ['p1'] });
  assert.ok(legalMoves(s, 'p1').canDone);
  s = ok(act(s, 'p1', { type: 'done' }));
  assert.equal(s.table.length, 0);
  assert.equal(s.attacker, 'p2');
});

test('taking: attackers can pile on up to the limit, then the defender picks it all up and is skipped', () => {
  let s = rigged({ hands: { p1: ['7S', '7C', '12D'], p2: ['6S', '9D'], p3: ['7D', '14C'] }, deck: [] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  s = ok(act(s, 'p2', { type: 'take' }));
  assert.equal(pending(s).kind, 'pile-on');
  s = ok(act(s, 'p3', { type: 'attack', card: '7D' })); // limit is 2 (p2 held 2 cards)
  assert.match(act(s, 'p1', { type: 'attack', card: '7C' }).error, /limit 2/);
  // Full, but the pickup still waits until every attacker says Done.
  s = ok(act(s, 'p1', { type: 'done' }));
  assert.equal(s.table.length, 2);
  s = ok(act(s, 'p3', { type: 'done' }));
  assert.equal(s.table.length, 0);
  assert.deepEqual(s.hands.p2.sort(), ['6S', '7D', '7S', '9D'].sort());
  assert.equal(s.attacker, 'p3');
  assert.equal(s.defender, 'p1');
});

test("can't pile on more uncovered cards than the defender holds", () => {
  let s = rigged({ hands: { p1: ['7S', '7C', '7D'], p2: ['8S', '9H'] }, deck: ['6H', '10S', '11S', '12S'] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  s = ok(act(s, 'p1', { type: 'attack', card: '7C' }));
  assert.match(act(s, 'p1', { type: 'attack', card: '7D' }).error, /limit 2|no cards left/);
});

test('perevodnoy: transfer with the same rank before beating anything', () => {
  let s = rigged({
    hands: { p1: ['7S', '13C'], p2: ['7D', '9C', '10C'], p3: ['8S', '8D', '12H'] },
    deck: ['6H', '14S', '12S'],
    settings: { transfer: true },
  });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  assert.deepEqual(legalMoves(s, 'p2').transfer, ['7D']);
  s = ok(act(s, 'p2', { type: 'transfer', card: '7D' }));
  assert.equal(s.attacker, 'p2');
  assert.equal(s.defender, 'p3');
  assert.equal(s.table.length, 2);
  // p3 can't transfer back (no 7) and can't transfer after beating.
  s = ok(act(s, 'p3', { type: 'defend', card: '8S', target: 0 }));
  assert.deepEqual(legalMoves(s, 'p3').transfer, []);
});

test('perevodnoy off: no transfers', () => {
  let s = rigged({ hands: { p1: ['7S'], p2: ['7D', '9C'], p3: ['8S', '8D'] }, deck: ['6H', '9S'] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  assert.deepEqual(legalMoves(s, 'p2').transfer, []);
  assert.match(act(s, 'p2', { type: 'transfer', card: '7D' }).error, /off/);
});

test("transfer needs the next player to have enough cards", () => {
  let s = rigged({
    hands: { p1: ['7S', '7C'], p2: ['7D', '9C', '10C'], p3: ['8S'] },
    deck: [],
    settings: { transfer: true },
  });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  s = ok(act(s, 'p1', { type: 'attack', card: '7C' }));
  assert.deepEqual(legalMoves(s, 'p2').transfer, []);
});

test('timeouts: lead plays the cheapest card, defender takes, attackers are done', () => {
  let s = rigged({ hands: { p1: ['14H', '7S', '13C'], p2: ['6S', '9D'] }, deck: ['6H', '10S', '11S', '12S'] });
  s = timeout(s);
  assert.deepEqual(s.table.map((x) => x.a), ['7S']);
  s = timeout(s);
  assert.ok(s.taking); // p2 takes; p1 still gets to pile on or say Done
  s = timeout(s);
  assert.equal(s.table.length, 0);
  assert.ok(s.hands.p2.includes('7S'));
});

test('nothing ends a bout on its own: covered or taken, attackers must tap Done', () => {
  let s = rigged({ hands: { p1: ['7S', '12D'], p2: ['8S', '9D'], p3: ['13C', '14C'] }, deck: [] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  s = ok(act(s, 'p2', { type: 'defend', card: '8S', target: 0 }));
  assert.deepEqual(pending(s).actors.sort(), ['p1', 'p3']);
  s = ok(act(s, 'p3', { type: 'done' }));
  assert.equal(s.table.length, 1);
  s = ok(act(s, 'p1', { type: 'done' }));
  assert.equal(s.table.length, 0);
});

test('game over: last player holding cards is the durak', () => {
  let s = rigged({ hands: { p1: ['7S'], p2: ['8S', '9D'] }, deck: [] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  s = ok(act(s, 'p2', { type: 'defend', card: '8S', target: 0 }));
  assert.equal(s.phase, 'over'); // p1 has no cards left, so there is nobody to wait for
  assert.equal(s.durak, 'p2');
  assert.equal(s.losses.p2, 1);
});

test('game over: both out on the same bout is a draw', () => {
  let s = rigged({ hands: { p1: ['7S'], p2: ['8S'] }, deck: [] });
  s = ok(act(s, 'p1', { type: 'attack', card: '7S' }));
  s = ok(act(s, 'p2', { type: 'defend', card: '8S', target: 0 }));
  assert.equal(s.phase, 'over');
  assert.equal(s.durak, null);
});

test('views never leak other hands', () => {
  const s = startGame(lobby(3), seededRng(9)).state;
  const v = playerView(s, 'p1');
  assert.equal(v.hand.length, 6);
  assert.ok(!JSON.stringify(publicView(s)).includes(s.hands.p2[0] + '"') || s.table.length);
  assert.equal(v.hands, undefined);
});
