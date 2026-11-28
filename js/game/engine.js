// Durak game state machine. Pure: every function takes a state and returns a
// new one (or {ok, state, error}); nothing here touches the DOM or network.
//
// Vocabulary
//   attacker   the main attacker of the current bout (the one who leads)
//   defender   the player being attacked
//   bout       one attack: cards go down, the defender beats them or takes them
//   throw in   any other player adding a card whose rank is already on the table
//   transfer   (perevodnoy only) the defender passes the attack on by adding a
//              card of the same rank before beating anything
//
// Rules as implemented are listed in README.md.

import { makeDeck, shuffle, rankOf, suitOf, beats, cardValue, cardLabel } from './cards.js';

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 6;
export const HAND_SIZE = 6;
export const MAX_ATTACK = 6;
export const TIMER_OPTIONS = [0, 15, 30, 60]; // seconds per step; 0 = off

export function timerLabel(t) {
  return t ? (t >= 60 ? `${t / 60} min` : `${t}s`) : 'Off';
}

const clone = (s) => JSON.parse(JSON.stringify(s));
const fail = (state, error) => ({ ok: false, state, error });

// ------------------------------------------------------------------ lobby

export function createGame() {
  return {
    phase: 'lobby', // lobby | playing | over
    players: [], // {id, name, bot}
    settings: { transfer: false, fullDeck: false, timer: 0 },
    losses: {}, // pid -> times they were the durak
    gameNumber: 0,
    seq: 0, // bumps on every change the clock cares about
    lastEvent: null,
  };
}

export function addPlayer(state, { id, name, bot = null }) {
  const s = clone(state);
  if (s.players.some((p) => p.id === id)) return s;
  s.players.push({ id, name: cleanName(name), bot });
  s.losses[id] ??= 0;
  return s;
}

export function renamePlayer(state, id, name) {
  const s = clone(state);
  const p = s.players.find((x) => x.id === id);
  if (p) p.name = cleanName(name);
  return s;
}

/** Only in the lobby: removing a player mid-game would break the deal. */
export function removePlayer(state, id) {
  if (state.phase === 'playing') return state;
  const s = clone(state);
  s.players = s.players.filter((p) => p.id !== id);
  delete s.losses[id];
  return s;
}

export function setSetting(state, key, value) {
  const s = clone(state);
  if (key === 'transfer' || key === 'fullDeck') {
    if (s.phase === 'playing') return state; // dealt with the old rules
    s.settings[key] = !!value;
  } else if (key === 'timer') {
    if (!TIMER_OPTIONS.includes(Number(value))) return state;
    s.settings.timer = Number(value);
    s.seq++; // restart the clock with the new length
  }
  return s;
}

function cleanName(n) {
  return String(n || 'Player').replace(/\s+/g, ' ').trim().slice(0, 16) || 'Player';
}

export function resetToLobby(state) {
  const s = clone(state);
  s.phase = 'lobby';
  for (const k of ['order', 'hands', 'deck', 'table', 'attacker', 'defender', 'out', 'taking', 'done', 'limit',
    'trump', 'trumpCard', 'discard', 'bout', 'durak', 'firstLead']) delete s[k];
  s.lastEvent = { seq: ++s.seq, type: 'lobby' };
  return s;
}

// ------------------------------------------------------------------ deal

export function startGame(state, rng = Math.random) {
  if (state.players.length < MIN_PLAYERS) return fail(state, `Durak needs at least ${MIN_PLAYERS} players.`);
  if (state.players.length > MAX_PLAYERS) return fail(state, `At most ${MAX_PLAYERS} players.`);
  const s = clone(state);
  s.phase = 'playing';
  s.gameNumber++;
  s.order = s.players.map((p) => p.id);
  s.hands = Object.fromEntries(s.order.map((p) => [p, []]));
  // The deck is a stack: deck[0] is the bottom card, turned face up as the
  // trump, and cards are drawn from the end, so the trump card goes last.
  s.deck = shuffle(makeDeck(s.settings.fullDeck), rng);
  for (let i = 0; i < HAND_SIZE; i++) for (const p of s.order) if (s.deck.length) s.hands[p].push(s.deck.pop());
  if (s.deck.length) {
    s.trumpCard = s.deck[0];
  } else {
    // Every card was dealt (six players, short deck): the last card dealt
    // decides trumps, and it stays in that player's hand.
    const last = s.order[s.order.length - 1];
    s.trumpCard = s.hands[last][s.hands[last].length - 1];
  }
  s.trump = suitOf(s.trumpCard);
  s.discard = 0;
  s.out = []; // pids in the order they got rid of all their cards
  s.durak = null;
  s.bout = 0;

  // Whoever holds the lowest trump leads. Nobody holding a trump at all
  // (possible with few players) falls back to the lowest card on the table.
  const lowestTrump = lowestCard(s, (c) => suitOf(c) === s.trump);
  const lead = lowestTrump || lowestCard(s, () => true);
  s.firstLead = { pid: lead.pid, card: lead.card, trump: !!lowestTrump };
  s.attacker = lead.pid;
  s.defender = nextIn(s, lead.pid);
  newBout(s);
  s.lastEvent = { seq: s.seq, type: 'start', ...s.firstLead };
  return { ok: true, state: s };
}

function lowestCard(s, pred) {
  let best = null;
  for (const pid of s.order) {
    for (const card of s.hands[pid]) {
      if (!pred(card)) continue;
      if (!best || rankOf(card) < rankOf(best.card)) best = { pid, card };
    }
  }
  return best;
}

function newBout(s) {
  s.table = []; // [{a, d, by}] attack card, defense card (or null), who attacked
  s.taking = false;
  s.done = {};
  s.limit = Math.min(MAX_ATTACK, s.hands[s.defender].length);
  s.bout++;
  s.seq++;
}

// ------------------------------------------------------------------ queries

/** Still in the game: has cards, or can still draw some. */
export function isIn(s, pid) {
  return !s.out.includes(pid) && (s.hands[pid].length > 0 || s.deck.length > 0);
}

/** The next player clockwise after `pid` who is still in (never `pid` itself). */
export function nextIn(s, pid) {
  const n = s.order.length;
  const i = s.order.indexOf(pid);
  for (let k = 1; k < n; k++) {
    const p = s.order[(i + k) % n];
    if (isIn(s, p)) return p;
  }
  return null;
}

const unbeatenCount = (s) => s.table.filter((x) => !x.d).length;
const allBeaten = (s) => s.table.length > 0 && unbeatenCount(s) === 0;
const tableRanks = (s) => new Set(s.table.flatMap((x) => [x.a, x.d]).filter(Boolean).map(rankOf));

/** Everyone who may add cards to this bout: in the game, not defending, holding cards. */
export function attackersOf(s) {
  return s.order.filter((p) => p !== s.defender && !s.out.includes(p) && s.hands[p].length > 0);
}

/** Is there room for one more attack card right now? */
function roomForMore(s) {
  if (s.table.length >= s.limit) return false;
  if (!s.taking && unbeatenCount(s) >= s.hands[s.defender].length) return false;
  return true;
}

/** Cards `pid` could legally add right now (lead or throw in). */
export function attackOptions(s, pid) {
  if (s.phase !== 'playing' || pid === s.defender || s.out.includes(pid)) return [];
  const hand = s.hands[pid] || [];
  if (s.table.length === 0) return pid === s.attacker ? hand.slice() : [];
  if (!roomForMore(s)) return [];
  const ranks = tableRanks(s);
  return hand.filter((c) => ranks.has(rankOf(c)));
}

/** For the defender: card -> indexes of the attack cards it can beat. */
export function defenseOptions(s, pid) {
  const out = {};
  if (s.phase !== 'playing' || pid !== s.defender || s.taking) return out;
  for (const c of s.hands[pid]) {
    const targets = [];
    s.table.forEach((x, i) => { if (!x.d && beats(x.a, c, s.trump)) targets.push(i); });
    if (targets.length) out[c] = targets;
  }
  return out;
}

/** For the defender in perevodnoy: cards that would pass the attack on. */
export function transferOptions(s, pid) {
  if (s.phase !== 'playing' || !s.settings.transfer || pid !== s.defender || s.taking) return [];
  if (!s.table.length || s.table.some((x) => x.d)) return [];
  const r = rankOf(s.table[0].a);
  if (s.table.some((x) => rankOf(x.a) !== r)) return [];
  const next = nextIn(s, pid);
  if (!next) return [];
  const total = s.table.length + 1;
  if (total > MAX_ATTACK || s.hands[next].length < total) return [];
  return s.hands[pid].filter((c) => rankOf(c) === r);
}

/** Who the game is waiting on, and for what. Drives the timer and the bots. */
export function pending(s) {
  if (s.phase !== 'playing') return null;
  if (s.table.length === 0) return { kind: 'lead', actors: [s.attacker] };
  if (!s.taking && unbeatenCount(s) > 0) return { kind: 'defend', actors: [s.defender] };
  // Every attacker has to say Done themselves, even with nothing to add, so
  // the game never moves on until people choose to.
  return { kind: s.taking ? 'pile-on' : 'throw', actors: attackersOf(s).filter((p) => !s.done[p]) };
}

/** Everything one player is allowed to do right now (sent to their phone). */
export function legalMoves(s, pid) {
  const p = pending(s);
  return {
    attack: attackOptions(s, pid),
    defend: defenseOptions(s, pid),
    transfer: transferOptions(s, pid),
    canTake: s.phase === 'playing' && pid === s.defender && !s.taking && unbeatenCount(s) > 0,
    canDone: !!p && (p.kind === 'throw' || p.kind === 'pile-on') && p.actors.includes(pid),
  };
}

// ------------------------------------------------------------------ actions

/**
 * Apply one player's action.
 *   {type:'attack', card}            lead, or throw in a matching rank
 *   {type:'defend', card, target}    beat table[target] with card
 *   {type:'transfer', card}          perevodnoy: pass the attack on
 *   {type:'take'}                    defender gives up and picks everything up
 *   {type:'done'}                    attacker has nothing (more) to add
 */
export function act(state, pid, action) {
  if (state.phase !== 'playing') return fail(state, 'The game is not running.');
  if (!state.order.includes(pid)) return fail(state, "You're not in this game.");
  if (state.out.includes(pid)) return fail(state, "You're already out of cards.");
  const s = clone(state);
  const hand = s.hands[pid];
  const has = (c) => hand.includes(c);
  const name = (p) => s.players.find((x) => x.id === p)?.name ?? 'Someone';

  switch (action?.type) {
    case 'attack': {
      const c = action.card;
      if (!has(c)) return fail(state, "That card isn't in your hand.");
      if (pid === s.defender) return fail(state, "You're defending this bout.");
      if (s.table.length === 0 && pid !== s.attacker) return fail(state, `Wait for ${name(s.attacker)} to lead.`);
      if (s.table.length > 0 && !tableRanks(s).has(rankOf(c))) return fail(state, 'You can only throw in a rank that is already on the table.');
      if (s.table.length >= s.limit) return fail(state, `No more cards this bout (limit ${s.limit}).`);
      if (!s.taking && unbeatenCount(s) >= s.hands[s.defender].length) return fail(state, `${name(s.defender)} has no cards left to cover another one.`);
      hand.splice(hand.indexOf(c), 1);
      s.table.push({ a: c, d: null, by: pid });
      s.done = {};
      s.lastEvent = { type: s.table.length === 1 ? 'lead' : 'throw', pid, card: c };
      break;
    }
    case 'defend': {
      const c = action.card;
      const t = Number(action.target);
      if (pid !== s.defender) return fail(state, 'Only the defender can beat cards.');
      if (s.taking) return fail(state, "You've already chosen to take.");
      if (!has(c)) return fail(state, "That card isn't in your hand.");
      const slot = s.table[t];
      if (!slot || slot.d) return fail(state, 'Pick an attack card that is still uncovered.');
      if (!beats(slot.a, c, s.trump)) return fail(state, `${cardLabel(c)} doesn't beat ${cardLabel(slot.a)}. Use a higher card of the same suit or a trump.`);
      hand.splice(hand.indexOf(c), 1);
      slot.d = c;
      s.done = {};
      s.lastEvent = { type: 'defend', pid, card: c, over: slot.a };
      break;
    }
    case 'transfer': {
      const c = action.card;
      if (!s.settings.transfer) return fail(state, 'Transferring is off in this game.');
      if (!transferOptions(state, pid).includes(c)) {
        if (pid !== s.defender) return fail(state, 'Only the defender can transfer.');
        if (s.table.some((x) => x.d)) return fail(state, "You can't transfer after beating a card.");
        if (rankOf(c) !== rankOf(s.table[0]?.a ?? '0X')) return fail(state, 'To transfer, play a card of the same rank as the attack.');
        return fail(state, `${name(nextIn(s, pid))} doesn't have enough cards to take a transfer.`);
      }
      const next = nextIn(s, pid);
      hand.splice(hand.indexOf(c), 1);
      s.table.push({ a: c, d: null, by: pid });
      s.attacker = pid;
      s.defender = next;
      s.limit = Math.min(MAX_ATTACK, s.hands[next].length);
      s.done = {};
      s.lastEvent = { type: 'transfer', pid, card: c, to: next };
      break;
    }
    case 'take': {
      if (pid !== s.defender) return fail(state, 'Only the defender can take.');
      if (s.taking) return fail(state, "You're already taking.");
      if (!unbeatenCount(s)) return fail(state, 'There is nothing uncovered to take.');
      s.taking = true;
      s.done = {};
      s.lastEvent = { type: 'take', pid };
      break;
    }
    case 'done': {
      if (pid === s.defender) return fail(state, "You're defending.");
      if (!s.table.length) return fail(state, 'Lead a card first.');
      if (!s.taking && !allBeaten(s)) return fail(state, `Wait until ${name(s.defender)} has beaten everything.`);
      s.done[pid] = true;
      s.lastEvent = { type: 'done', pid };
      break;
    }
    default:
      return fail(state, 'Unknown action.');
  }
  s.seq++;
  s.lastEvent.seq = s.seq;
  maybeEndBout(s);
  return { ok: true, state: s };
}

/** The clock ran out on whoever the game was waiting for. */
export function timeout(state) {
  const p = pending(state);
  if (!p) return state;
  if (p.kind === 'lead') return act(state, p.actors[0], { type: 'attack', card: cheapest(state, state.hands[p.actors[0]]) }).state;
  if (p.kind === 'defend') {
    const r = act(state, state.defender, { type: 'take' });
    if (r.ok) r.state.lastEvent.timedOut = true;
    return r.state;
  }
  // Attackers who didn't act are treated as done.
  const s = clone(state);
  for (const pid of p.actors) s.done[pid] = true;
  s.seq++;
  s.lastEvent = { seq: s.seq, type: 'timeout' };
  maybeEndBout(s);
  return s;
}

export function cheapest(s, cards) {
  return cards.slice().sort((a, b) => cardValue(a, s.trump) - cardValue(b, s.trump))[0];
}

function maybeEndBout(s) {
  if (!s.table.length) return;
  const attackers = attackersOf(s);
  const allDone = attackers.every((p) => s.done[p]);
  if (!allDone) return;
  if (s.taking) endBout(s, true);
  else if (allBeaten(s)) endBout(s, false);
}

function endBout(s, taken) {
  const def = s.defender;
  const att = s.attacker;
  const cards = s.table.flatMap((x) => [x.a, x.d]).filter(Boolean);
  if (taken) s.hands[def].push(...cards);
  else s.discard += cards.length;
  const result = { type: taken ? 'took' : 'beaten', pid: def, cards, bout: s.bout };

  // Refill to six: the main attacker first, then the other attackers
  // clockwise, and the defender last.
  const n = s.order.length;
  const start = s.order.indexOf(att);
  const drawOrder = [];
  for (let k = 0; k < n; k++) {
    const p = s.order[(start + k) % n];
    if (p !== def) drawOrder.push(p);
  }
  drawOrder.push(def);
  const drew = {};
  for (const p of drawOrder) {
    if (s.out.includes(p)) continue;
    while (s.hands[p].length < HAND_SIZE && s.deck.length) {
      s.hands[p].push(s.deck.pop());
      drew[p] = (drew[p] || 0) + 1;
    }
  }
  result.drew = drew;

  // With the deck gone, an empty hand means you're out (safe).
  const newlyOut = [];
  if (!s.deck.length) {
    for (const p of drawOrder) {
      if (!s.out.includes(p) && s.hands[p].length === 0) {
        s.out.push(p);
        newlyOut.push(p);
      }
    }
  }
  result.out = newlyOut;

  const remaining = s.order.filter((p) => !s.out.includes(p));
  if (remaining.length <= 1) {
    s.phase = 'over';
    s.durak = remaining[0] ?? null; // nobody left holding cards: a draw
    if (s.durak) s.losses[s.durak] = (s.losses[s.durak] || 0) + 1;
    s.table = [];
    s.taking = false;
    s.done = {};
    s.seq++;
    s.lastEvent = { ...result, seq: s.seq, gameOver: true, durak: s.durak };
    return;
  }

  // Beaten: the defender attacks next. Took: they're skipped.
  const nextAttacker = taken ? nextIn(s, def) : (isIn(s, def) ? def : nextIn(s, def));
  s.attacker = nextAttacker;
  s.defender = nextIn(s, nextAttacker);
  newBout(s);
  s.lastEvent = { ...result, seq: s.seq };
}

// ------------------------------------------------------------------ views

/** What everyone may see (the TV and every phone). No hands. */
export function publicView(s) {
  const v = {
    phase: s.phase,
    settings: s.settings,
    players: s.players.map((p) => ({
      id: p.id,
      name: p.name,
      bot: p.bot,
      count: s.hands?.[p.id]?.length ?? 0,
      losses: s.losses[p.id] || 0,
    })),
    gameNumber: s.gameNumber,
    seq: s.seq,
    lastEvent: s.lastEvent,
  };
  if (s.phase === 'lobby') return v;
  const p = pending(s);
  Object.assign(v, {
    order: s.order,
    attacker: s.attacker,
    defender: s.defender,
    table: s.table,
    taking: s.taking,
    done: Object.keys(s.done).filter((k) => s.done[k]),
    limit: s.limit,
    deckCount: s.deck.length,
    trump: s.trump,
    trumpCard: s.trumpCard,
    // If every card was dealt, the trump card is in someone's hand; don't
    // keep showing it as if it were still on the table.
    trumpOnTable: s.deck.length > 0,
    discard: s.discard,
    out: s.out,
    durak: s.durak,
    firstLead: s.firstLead,
    pending: p,
    bout: s.bout,
  });
  return v;
}

/** One phone's view: the public view plus their own hand and legal moves. */
export function playerView(s, pid) {
  const v = publicView(s);
  v.you = pid;
  if (s.phase !== 'lobby' && s.hands?.[pid]) {
    v.hand = s.hands[pid].slice();
    v.legal = legalMoves(s, pid);
  }
  return v;
}

/** Old saves get any newer fields filled in. */
export function restoreGame(saved) {
  const s = { ...createGame(), ...saved };
  s.settings = { ...createGame().settings, ...(saved.settings || {}) };
  return s;
}
