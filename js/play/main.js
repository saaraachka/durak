// Phone controller. A thin client: it shows whatever the table sends (the
// public state, your own hand and the moves you're allowed), and sends your
// chosen move back for the table to check.

import { APP_ID, SOUNDS, SITE_ROOT, peerOptions } from '../config.js';
import { createSoundPlayer } from '../audio/player.js';
import { phoneCues, mustAct, ordinal } from '../audio/cues.js';
import { createHaptics } from '../ui/haptics.js';
import { transportFromUrl } from '../net/transports.js';
import { diagnose } from './diagnose.js';
import { joinRoom, normalizeCode } from '../net/room.js';
import { cardLabel, sortBySuit, sortByRank, SUIT_SYMBOL, RED } from '../game/cards.js';
import { timerLabel } from '../game/engine.js';
import { cardHtml, escapeHtml, BOT_ICON } from '../ui/card-view.js';

const params = new URLSearchParams(location.search);
const slot = params.get('slot') || ''; // lets several tabs in one browser be different players
const SESSION_KEY = `${APP_ID}:session${slot ? ':' + slot : ''}`;
const NAME_KEY = `${APP_ID}:name${slot ? ':' + slot : ''}`;
const SORT_KEY = `${APP_ID}:sort`;
const $ = (id) => document.getElementById(id);

const sfx = createSoundPlayer({ manifest: SOUNDS, baseUrl: SITE_ROOT, where: 'phone', storageKey: `${APP_ID}:sound:phone` });
const haptics = createHaptics({ storageKey: `${APP_ID}:haptics` });
function cue(c) {
  if (!c) return;
  if (c.sound) sfx.play(c.sound, { delay: c.delay ?? 0 });
  if (c.haptic) haptics.fire(c.haptic);
  if (c.flash) flashYourTurn(c.flashText);
}
const unlockAudio = () => sfx.unlock();
window.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

let conn = null;
let S = null; // latest view from the table
let stateAt = 0;
let remainingAtReceipt = null;
let sel = null; // selected card
let sortMode = store.get(SORT_KEY) || 'suit';
let takeArmed = false;
let takeTimer = null;
let message = null; // {text, tone}
let messageTimer = null;
let sentAt = 0; // a move is on its way to the table

function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
}

// ------------------------------------------------------------------ join

function initJoin() {
  const session = store.get(SESSION_KEY);
  const roomParam = normalizeCode(params.get('room'));
  const nameParam = params.get('name');
  $('codeInput').value = roomParam || session?.room || '';
  $('nameInput').value = nameParam || store.get(NAME_KEY) || '';

  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = normalizeCode($('codeInput').value);
    const name = $('nameInput').value.trim();
    if (code.length !== 4) return ($('joinError').textContent = 'Room codes are 4 letters.');
    if (!name) return ($('joinError').textContent = 'Enter your name.');
    unlockAudio();
    start(code, name);
  });
  $('codeInput').addEventListener('input', (e) => (e.target.value = normalizeCode(e.target.value)));
  $('cancelJoin').addEventListener('click', () => {
    conn?.close();
    conn = null;
    store.del(SESSION_KEY);
    showDiag({ tone: 'wait', text: '' });
    setJoining(false);
  });

  show('join');
  if (session?.room && (!roomParam || roomParam === session.room)) return start(session.room, session.name);
  if (roomParam && nameParam && params.has('autojoin')) return start(roomParam, nameParam);
  if (roomParam) $('nameInput').focus();
}

function setJoining(on) {
  $('codeInput').disabled = on;
  $('nameInput').disabled = on;
  $('joinBtn').disabled = on;
  $('joinBtn').textContent = on ? 'Connecting…' : 'Join table';
  $('cancelJoin').hidden = !on;
  if (!on) $('diag').hidden = !$('diag').classList.contains('bad');
}

function start(code, name) {
  store.set(NAME_KEY, name);
  store.set(SESSION_KEY, { room: code, name });
  const u = new URL(location.href);
  u.searchParams.set('room', code);
  u.searchParams.delete('autojoin');
  history.replaceState(null, '', u);
  $('codeInput').value = code;
  $('nameInput').value = name;
  $('joinError').textContent = '';
  show('join');
  setJoining(true);
  conn = joinRoom({ appId: APP_ID, code, hello: { name }, slot, transport: transportFromUrl(location.search, peerOptions()) });
  conn.on('status', onStatus);
  conn.on('message', onMessage);
  showDiag(diagnose('connecting', null, { code }));
}

function leave() {
  store.del(SESSION_KEY);
  conn?.send({ type: 'leave' });
  setTimeout(() => conn?.close(), 150);
  const u = new URL(location.href);
  u.searchParams.delete('room');
  setTimeout(() => location.replace(u.href), 200);
}
$('leaveBtn').addEventListener('click', leave);

function showDiag(d) {
  for (const id of ['diag', 'waitDiag']) {
    const el = $(id);
    el.className = `diag ${d.tone}`;
    el.querySelector('.dot').className = `dot ${d.tone === 'ok' ? 'on' : d.tone === 'bad' ? 'off' : 'wait'}`;
    el.lastElementChild.textContent = d.text;
  }
  $('diag').hidden = !d.text;
  $('waitDiag').hidden = !d.text || d.tone === 'ok';
  $('offline').textContent = d.tone === 'bad' ? d.text : 'Reconnecting… your cards are safe.';
}

function onStatus(status, detail) {
  if (!conn) return;
  const online = status === 'connected';
  showDiag(diagnose(status, detail, { code: conn.code, lastError: conn.lastError, attempt: conn.attempt }));
  $('connDot').className = `dot ${online ? 'on' : status === 'rejected' ? 'off' : 'wait'}`;
  $('offline').hidden = online || !S;
  if (status === 'rejected') {
    store.del(SESSION_KEY);
    S = null;
    conn = null;
    show('join');
    setJoining(false);
    $('joinError').textContent = typeof detail === 'string' ? detail : '';
    return;
  }
  if (online) conn.send({ type: 'sync' });
  render();
}

function onMessage(msg) {
  if (msg.type === 'state') {
    const prev = S;
    S = msg.state;
    stateAt = Date.now();
    remainingAtReceipt = msg.remainingMs;
    sentAt = 0;
    if (sel && (!S.hand?.includes(sel) || !canSelect())) sel = null;
    if (!S.legal?.canTake) disarmTake();
    render();
    for (const c of phoneCues(prev, S)) cue(c);
    noticeFromEvent(prev, S);
  } else if (msg.type === 'error') {
    sentAt = 0;
    say(msg.message, 'err');
    cue({ sound: 'commitError', haptic: 'double' });
  }
}

// ------------------------------------------------------------------ helpers

const nameOf = (pid) => (pid === S?.you ? 'You' : S?.players.find((p) => p.id === pid)?.name ?? 'Someone');
const legal = () => S?.legal || { attack: [], defend: {}, transfer: [], canTake: false, canDone: false };
const amOut = () => !!S?.out?.includes(S.you);
const iAmDef = () => S?.defender === S?.you;
const uncovered = () => (S?.table || []).map((x, i) => (x.d ? -1 : i)).filter((i) => i >= 0);
/** The one hint kept on purpose: cards you could throw in right now. */
const throwable = () => (S?.table?.length && !iAmDef() ? legal().attack : []);
/** Perevodnoy is on and nothing is beaten yet. Whether your card works is up to you. */
const canTransferNow = () => !!(S?.settings.transfer && iAmDef() && !S.taking && S.table.length && !S.table.some((x) => x.d));
/** Can you pick up a card at all right now (to lead, throw in or defend)? */
function canSelect() {
  if (!S || S.phase !== 'playing' || amOut() || !S.hand?.length) return false;
  if (!S.table.length) return S.attacker === S.you;
  return iAmDef() ? !S.taking : true;
}

function send(action) {
  if (!conn || sentAt) return;
  sentAt = Date.now();
  conn.send({ type: 'act', action });
  sel = null;
  disarmTake();
  if (action.type !== 'done' && action.type !== 'take') cue({ sound: 'snap', haptic: 'tick' });
  else cue({ haptic: 'tick' });
  render();
  // If the table never answers (connection hiccup), unlock the buttons.
  setTimeout(() => { if (sentAt && Date.now() - sentAt >= 2900) { sentAt = 0; render(); } }, 3000);
}

function say(text, tone = 'note', ms = 3500) {
  message = { text, tone };
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { message = null; renderInfo(); }, ms);
  renderInfo();
}

function noticeFromEvent(prev, v) {
  const e = v.lastEvent;
  if (!prev || !e || e.seq === prev.lastEvent?.seq || v.phase !== 'playing') return;
  if (e.type === 'transfer' && e.to === v.you) say(`${nameOf(e.pid)} transferred the attack to you!`, 'err');
  else if (e.type === 'transfer') say(`${nameOf(e.pid)} transferred to ${nameOf(e.to)}`);
  else if (e.type === 'start') say(`${nameOf(e.pid)} ${e.pid === v.you ? 'lead' : 'leads'}: ${e.trump ? 'lowest trump' : 'lowest card'} ${cardLabel(e.card)}`);
  else if (e.type === 'took' && e.pid === v.you) say(`You picked up ${e.cards.length} card${e.cards.length === 1 ? '' : 's'}`);
  else if (e.type === 'take' && e.timedOut && e.pid === v.you) say('Time ran out, so you take.', 'err');
  else if (e.type === 'beaten' && e.pid === v.you) say('Bito! You beat everything.');
}

function disarmTake() {
  takeArmed = false;
  clearTimeout(takeTimer);
}

// ------------------------------------------------------------------ render

function render() {
  if (!S) return;
  if (S.phase === 'lobby') return renderLobby();
  if (S.phase === 'over') return renderOver();
  show('game');
  renderGame();
}

function renderLobby() {
  sel = null;
  show('wait');
  $('waitIcon').className = 'spinner done';
  $('waitTitle').textContent = "You're in!";
  $('waitText').textContent = S.players.length < 2 ? 'Waiting for more players…' : 'Waiting for the table to start the game…';
  $('waitPlayers').innerHTML = S.players.map((p) => `<li class="${p.id === S.you ? 'me' : ''}">${p.bot ? BOT_ICON : '<span class="dot on"></span>'}${escapeHtml(p.name)}${p.id === S.you ? ' <small class="muted">(you)</small>' : ''}<span class="right">${p.losses ? `durak ×${p.losses}` : ''}</span></li>`).join('');
  const st = S.settings;
  $('waitRules').textContent = `${st.transfer ? 'Perevodnoy (transfers on)' : 'Podkidnoy (no transfers)'} · ${st.fullDeck ? 'full 52-card deck' : '36 cards'} · timer ${timerLabel(st.timer).toLowerCase()}`;
}

function renderOver() {
  show('over');
  const me = S.you;
  const durak = S.durak;
  $('overIcon').textContent = durak === me ? '🃏' : durak ? '🎉' : '🤝';
  $('overTitle').textContent = durak === me ? "You're the durak!" : durak ? `You're safe! ${nameOf(durak)} is the durak.` : 'A draw: nobody is the durak';
  const place = S.out.indexOf(me);
  $('overText').textContent = place >= 0 ? `You got out ${ordinal(place + 1)}.` : '';
  const rows = S.out.map((pid, i) => `<li class="${pid === me ? 'me' : ''}">${ordinal(i + 1)} · ${escapeHtml(nameOf(pid))}<span class="right">durak ×${S.players.find((p) => p.id === pid)?.losses ?? 0}</span></li>`);
  if (durak) rows.push(`<li class="durak ${durak === me ? 'me' : ''}">Durak · ${escapeHtml(nameOf(durak))}<span class="right">durak ×${S.players.find((p) => p.id === durak)?.losses ?? 0}</span></li>`);
  $('overList').innerHTML = rows.join('');
}

function renderGame() {
  const L = legal();
  const p = S.pending;
  const must = mustAct(S) || L.canDone;
  const canAdd = !must && throwable().length > 0;
  const g = $('game');
  g.classList.toggle('must-act', must);
  g.classList.toggle('can-add', canAdd);
  $('offline').hidden = !conn || conn.status === 'connected';

  // One line about what YOU should do right now.
  const D = nameOf(S.defender);
  let title = '';
  let sub = '';
  if (amOut()) { title = "You're out: safe!"; sub = 'Watching the rest of the game'; }
  else if (!p) { title = ''; }
  else if (p.kind === 'lead') {
    if (S.attacker === S.you) { title = 'Your attack'; sub = `Pick a card to lead against ${D}`; }
    else if (iAmDef()) { title = "You're being attacked"; sub = `Waiting for ${nameOf(S.attacker)} to lead`; }
    else { title = 'Waiting'; sub = `${nameOf(S.attacker)} is about to lead`; }
  } else if (p.kind === 'defend') {
    if (iAmDef()) { title = 'Your defense'; sub = canTransferNow() ? 'Beat each card, transfer, or take' : 'Beat each card, or take them'; }
    else { title = `${D} is defending`; sub = throwable().length ? 'Highlighted cards can be thrown in' : 'Nothing of yours matches the table'; }
  } else if (p.kind === 'throw') {
    if (iAmDef()) { title = 'All covered'; sub = 'Waiting for everyone to tap Done'; }
    else if (L.canDone) { title = 'All covered'; sub = throwable().length ? 'Throw in a highlighted card, or tap Done' : 'Tap Done when you have nothing to add'; }
    else { title = 'All covered'; sub = "You're done · waiting on the others"; }
  } else {
    if (iAmDef()) { title = "You're taking"; sub = 'The others can add more before you pick up'; }
    else if (L.canDone) { title = `${D} is taking`; sub = throwable().length ? 'Add a highlighted card, or tap Done' : 'Tap Done when you have nothing to add'; }
    else { title = `${D} is taking`; sub = "You're done · waiting on the others"; }
  }
  $('turnText').textContent = title;
  $('subText').textContent = sub;

  const red = RED.has(S.trump);
  $('trumpChip').className = `trump-chip ${red ? 'red' : ''}`;
  $('trumpChip').innerHTML = `<small>Trump</small><span class="s">${SUIT_SYMBOL[S.trump]}</span>`;

  renderMatchup();
  renderOthers();
  renderTable();
  renderInfo();
  renderHand();
  renderActions();
  renderTimer();
}

/** Big and plain: who is attacking whom right now. */
function renderMatchup() {
  const side = (pid, label) => {
    const me = pid === S.you;
    const pl = S.players.find((x) => x.id === pid);
    return `<div class="mu-side ${me ? 'me' : ''}"><small>${label}</small><b>${me ? 'You' : escapeHtml(pl?.name ?? '?')}</b><span class="mu-count">${pl?.count ?? 0} card${pl?.count === 1 ? '' : 's'}</span></div>`;
  };
  $('matchup').innerHTML = side(S.attacker, 'Attacking')
    + `<div class="mu-arrow" aria-hidden="true">→</div>`
    + side(S.defender, S.taking ? 'Taking' : 'Defending')
    + `<div class="mu-deck">${S.deckCount ? `${S.deckCount} in deck` : 'Deck empty'}</div>`;
  $('matchup').classList.toggle('taking', !!S.taking);
}

function renderOthers() {
  const n = S.order.length;
  const start = S.order.indexOf(S.you);
  const html = [];
  for (let k = 1; k < n; k++) {
    const pid = S.order[(start + k) % n];
    if (pid === S.attacker || pid === S.defender) continue;
    const pl = S.players.find((x) => x.id === pid);
    const place = S.out.indexOf(pid);
    const tag = place >= 0 ? `<span class="tag">out ${ordinal(place + 1)}</span>`
      : S.done.includes(pid) ? '<span class="tag done">✓ done</span>' : '';
    html.push(`<div class="opp ${place >= 0 ? 'out' : ''}">${pl.bot ? BOT_ICON : ''}${escapeHtml(pl.name)} <span class="n">${pl.count}</span>${tag}</div>`);
  }
  const attDone = S.attacker !== S.you && S.done.includes(S.attacker) ? `<div class="opp"><span class="tag done">✓</span>${escapeHtml(nameOf(S.attacker))} is done</div>` : '';
  $('others').innerHTML = html.length || attDone ? `<span class="others-lbl">Also playing</span>${html.join('')}${attDone}` : '';
}

function renderTable() {
  const area = $('tableArea');
  area.classList.toggle('taking', !!S.taking);
  const vw = Math.min(window.innerWidth, 560);
  const cw = S.table.length > 4 ? Math.floor((vw - 70) / 5.2) : Math.floor((vw - 60) / 4.6);
  $('tableCards').style.setProperty('--cw', `${Math.max(40, Math.min(66, cw))}px`);
  if (!S.table.length) {
    $('tableCards').innerHTML = `<div class="table-empty">${S.attacker === S.you ? 'Pick a card from your hand to attack.' : `Waiting for <b>${escapeHtml(nameOf(S.attacker))}</b> to lead.`}</div>`;
    return;
  }
  // While you're defending with a card picked, every uncovered card is
  // tappable. They all look the same: choosing a valid one is up to you.
  const pick = sel && iAmDef() && !S.taking;
  $('tableCards').innerHTML = S.table.map((x, i) => `<div class="pair">${cardHtml(x.a, { cls: `att ${pick && !x.d ? 'target' : ''}`, attrs: { 'data-target': i } })}${x.d ? cardHtml(x.d, { cls: 'def' }) : ''}</div>`).join('');
}

function renderInfo() {
  const el = $('info');
  if (!S || S.phase !== 'playing') return (el.innerHTML = '');
  if (message) return (el.innerHTML = `<span class="${message.tone === 'err' ? 'err' : 'note'}">${escapeHtml(message.text)}</span>`);
  if (sel && iAmDef() && !S.taking && uncovered().length > 1) return (el.innerHTML = `<span class="note">Tap the card on the table you want to beat with ${cardLabel(sel)}</span>`);
  el.innerHTML = '';
}

function renderHand() {
  const hand = S.hand || [];
  const sorted = sortMode === 'rank' ? sortByRank(hand, S.trump) : sortBySuit(hand, S.trump);
  const can = new Set(throwable());
  const vw = Math.min(window.innerWidth, 560);
  const cw = Math.max(48, Math.min(78, Math.floor((vw - 28) / 5.3)));
  const handEl = $('hand');
  handEl.style.setProperty('--cw', `${cw}px`);
  // Squeeze cards together as the hand grows so more fit per row.
  const perRow = (n) => Math.floor((vw - 24 - cw) / (cw * (1 - n))) + 1;
  let overlap = 0.12;
  while (overlap < 0.55 && perRow(overlap) < Math.min(sorted.length, 9)) overlap += 0.04;
  handEl.style.setProperty('--overlap', overlap.toFixed(2));
  $('sortBtn').textContent = sortMode === 'rank' ? 'Sort by suit' : 'Sort by rank';
  $('handCount').textContent = `${hand.length} card${hand.length === 1 ? '' : 's'} · ★ = trump`;
  if (!hand.length) {
    handEl.innerHTML = `<div class="hand-empty">${amOut() ? "No cards left. You're safe!" : 'No cards.'}</div>`;
    return;
  }
  handEl.innerHTML = sorted.map((c) => cardHtml(c, { trump: S.trump, cls: [c === sel ? 'sel' : '', can.has(c) && !sentAt ? 'throwable' : ''].join(' ') })).join('');
}

function renderActions() {
  const L = legal();
  const btns = [];
  const leading = S.pending?.kind === 'lead' && S.attacker === S.you;
  if (sel && leading) btns.push(`<button class="btn primary" data-do="attack">Play ${cardLabel(sel)}</button>`);
  if (sel && S.table.length && !iAmDef()) btns.push(`<button class="btn primary" data-do="attack">Throw in ${cardLabel(sel)}</button>`);
  if (sel && iAmDef() && !S.taking && uncovered().length === 1) btns.push(`<button class="btn primary" data-do="defend">Beat ${cardLabel(S.table[uncovered()[0]].a)}</button>`);
  if (sel && canTransferNow()) btns.push(`<button class="btn transfer" data-do="transfer">Transfer → ${escapeHtml(nameOf(nextDefender()))}</button>`);
  if (L.canTake) btns.push(`<button class="btn take ${takeArmed ? 'armed' : ''}" data-do="take">${takeArmed ? 'Tap again to take' : 'Take'}</button>`);
  if (L.canDone) btns.push(`<button class="btn done" data-do="done">Done${S.taking ? '' : ' (bito)'}</button>`);
  if (!btns.length) {
    const hint = sentAt ? 'Sending…'
      : amOut() ? 'Enjoy the show'
        : leading ? 'Pick a card to lead'
          : iAmDef() && S.pending?.kind === 'defend' ? 'Pick a card to beat with'
            : throwable().length ? 'Tap a highlighted card to throw it in'
              : 'Waiting…';
    btns.push(`<div class="waiting">${hint}</div>`);
  }
  $('actions').innerHTML = btns.join('');
  if (sentAt) for (const b of $('actions').querySelectorAll('button')) b.disabled = true;
}

function nextDefender() {
  // Mirrors the engine: next player clockwise after you who still has cards.
  const n = S.order.length;
  const i = S.order.indexOf(S.you);
  for (let k = 1; k < n; k++) {
    const pid = S.order[(i + k) % n];
    const pl = S.players.find((x) => x.id === pid);
    if (!S.out.includes(pid) && (pl.count > 0 || S.deckCount > 0)) return pid;
  }
  return null;
}

function renderTimer() {
  const el = $('timer');
  if (!S || S.phase !== 'playing' || remainingAtReceipt == null) return (el.hidden = true);
  const left = Math.max(0, remainingAtReceipt - (Date.now() - stateAt));
  const s = Math.ceil(left / 1000);
  el.hidden = false;
  el.textContent = s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
  el.classList.toggle('low', s <= 5 && (mustAct(S) || legal().canDone));
}
setInterval(renderTimer, 250);

// ------------------------------------------------------------------ input

$('hand').addEventListener('click', (e) => {
  const el = e.target.closest('.card[data-card]');
  if (!el || !S || sentAt || !canSelect()) return;
  const c = el.dataset.card;
  if (sel === c) {
    // Second tap on the same card: play it, or beat the only open card.
    if (S.pending?.kind === 'lead' && S.attacker === S.you) return send({ type: 'attack', card: c });
    if (S.table.length && !iAmDef()) return send({ type: 'attack', card: c });
    if (iAmDef() && !S.taking && uncovered().length === 1) return send({ type: 'defend', card: c, target: uncovered()[0] });
    sel = null;
    return render();
  }
  sel = c;
  cue({ sound: 'pickup', haptic: 'tick' });
  render();
});

$('tableCards').addEventListener('click', (e) => {
  const el = e.target.closest('.card.target');
  if (!el || !sel || sentAt) return;
  send({ type: 'defend', card: sel, target: Number(el.dataset.target) });
});

$('actions').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-do]');
  if (!b || !S || sentAt) return;
  switch (b.dataset.do) {
    case 'attack': return send({ type: 'attack', card: sel });
    case 'defend': return send({ type: 'defend', card: sel, target: uncovered()[0] });
    case 'transfer': return send({ type: 'transfer', card: sel });
    case 'done': return send({ type: 'done' });
    case 'take':
      if (!takeArmed) {
        takeArmed = true;
        haptics.fire('tick');
        clearTimeout(takeTimer);
        takeTimer = setTimeout(() => { takeArmed = false; render(); }, 3000);
        return render();
      }
      return send({ type: 'take' });
  }
});

$('sortBtn').addEventListener('click', () => {
  sortMode = sortMode === 'rank' ? 'suit' : 'rank';
  store.set(SORT_KEY, sortMode);
  render();
});

window.addEventListener('resize', () => render());

let flashTimer = null;
function flashYourTurn(text = 'Your turn') {
  const f = $('turnFlash');
  f.querySelector('.turn-flash-banner').textContent = text;
  f.hidden = false;
  f.classList.remove('go');
  void f.offsetWidth;
  f.classList.add('go');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => (f.hidden = true), 1700);
}

function renderToggles() {
  for (const b of document.querySelectorAll('[data-toggle="sound"]')) {
    b.setAttribute('aria-pressed', String(!sfx.muted));
    b.classList.toggle('off', sfx.muted);
    b.title = sfx.muted ? 'Sound off' : 'Sound on';
    const label = b.querySelector('.lbl');
    if (label) label.textContent = sfx.muted ? 'Sound off' : 'Sound on';
  }
  for (const b of document.querySelectorAll('[data-toggle="haptics"]')) {
    b.setAttribute('aria-pressed', String(haptics.enabled));
    b.classList.toggle('off', !haptics.enabled);
    b.title = haptics.enabled ? 'Vibration on' : 'Vibration off';
    const label = b.querySelector('.lbl');
    if (label) label.textContent = haptics.enabled ? 'Vibration on' : 'Vibration off';
  }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-toggle]');
  if (!b) return;
  if (b.dataset.toggle === 'sound') {
    sfx.setMuted(!sfx.muted);
    unlockAudio();
    if (!sfx.muted) sfx.play('snap');
  } else {
    haptics.setEnabled(!haptics.enabled);
    haptics.fire('tick');
  }
  renderToggles();
});
renderToggles();

initJoin();
