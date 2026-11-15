// Card markup shared by the table and the phones. Sizes scale from --cw.

import { rankOf, suitOf, rankLabel, SUIT_SYMBOL, RED } from '../game/cards.js';

export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const BOT_ICON = '<svg class="bot-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="7" width="16" height="12" rx="3" fill="currentColor"/><circle cx="9" cy="13" r="1.7" fill="#0b2a22"/><circle cx="15" cy="13" r="1.7" fill="#0b2a22"/><path d="M12 3v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="3" r="1.5" fill="currentColor"/></svg>';

/**
 * @param {string} c         card id like "10H"
 * @param {object} o
 * @param {string} [o.trump] trump suit; trump cards get the gold outline
 * @param {string} [o.cls]   extra classes
 * @param {object} [o.attrs] extra attributes
 */
export function cardHtml(c, { trump = null, cls = '', attrs = {} } = {}) {
  const r = rankLabel(rankOf(c));
  const s = suitOf(c);
  const sym = SUIT_SYMBOL[s];
  const classes = ['card', RED.has(s) ? 'red' : 'black', s === trump ? 'trump' : '', cls].filter(Boolean).join(' ');
  const extra = Object.entries(attrs).map(([k, v]) => ` ${k}="${escapeHtml(v)}"`).join('');
  return `<div class="${classes}" data-card="${c}"${extra} aria-label="${r}${sym}${s === trump ? ' (trump)' : ''}">`
    + `<span class="corner tl"><b>${r}</b><i>${sym}</i></span>`
    + `<span class="pip">${sym}</span>`
    + `<span class="corner br"><b>${r}</b><i>${sym}</i></span>`
    + (s === trump ? '<span class="trump-tag" aria-hidden="true">★</span>' : '')
    + `</div>`;
}

export function backHtml(cls = '') {
  return `<div class="card back ${cls}" aria-hidden="true"></div>`;
}

/** A fanned row of n card backs (capped so big hands stay tidy). */
export function fanHtml(n, cap = 12) {
  const shown = Math.min(n, cap);
  let h = '';
  for (let i = 0; i < shown; i++) h += backHtml();
  return `<div class="fan" style="--n:${shown}">${h}</div>`;
}
