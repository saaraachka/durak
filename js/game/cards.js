// Cards are short strings: rank (2–14) followed by a suit letter.
//   "6H" = six of hearts, "11S" = jack of spades, "14D" = ace of diamonds.
// Pure; no DOM.

export const SUITS = ['S', 'C', 'D', 'H']; // spades, clubs, diamonds, hearts
export const SUIT_SYMBOL = { S: '♠', C: '♣', D: '♦', H: '♥' };
export const SUIT_NAME = { S: 'spades', C: 'clubs', D: 'diamonds', H: 'hearts' };
export const RED = new Set(['D', 'H']);

export const rankOf = (c) => Number(c.slice(0, -1));
export const suitOf = (c) => c.slice(-1);

export function rankLabel(r) {
  return { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' }[r] || String(r);
}
export const cardLabel = (c) => `${rankLabel(rankOf(c))}${SUIT_SYMBOL[suitOf(c)]}`;

/** 36 cards (6 through ace), or the full 52 (2 through ace). */
export function makeDeck(full = false) {
  const low = full ? 2 : 6;
  const deck = [];
  for (const s of SUITS) for (let r = low; r <= 14; r++) deck.push(`${r}${s}`);
  return deck;
}

export function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Does `defense` beat `attack` when `trump` is the trump suit? */
export function beats(attack, defense, trump) {
  const sa = suitOf(attack);
  const sd = suitOf(defense);
  if (sa === sd) return rankOf(defense) > rankOf(attack);
  return sd === trump;
}

/** A rough "how precious is this card" number: trumps outrank everything. */
export const cardValue = (c, trump) => rankOf(c) + (suitOf(c) === trump ? 20 : 0);

/** Hand order for display: suits grouped, trumps last, low to high within a suit. */
export function sortBySuit(hand, trump) {
  const order = SUITS.filter((s) => s !== trump).concat(trump ? [trump] : []);
  return hand.slice().sort((a, b) => order.indexOf(suitOf(a)) - order.indexOf(suitOf(b)) || rankOf(a) - rankOf(b));
}

/** Low to high by rank, trumps last. */
export function sortByRank(hand, trump) {
  return hand.slice().sort((a, b) => cardValue(a, trump) - cardValue(b, trump) || SUITS.indexOf(suitOf(a)) - SUITS.indexOf(suitOf(b)));
}

/** Deterministic RNG for tests and replays. */
export function seededRng(seed = 1) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}
