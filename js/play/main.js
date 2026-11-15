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
    if (sel && !isPlayable(sel)) sel = null;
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
function isPlayable(c) {
  const L = legal();
  return L.attack.includes(c) || !!L.defend[c] || L.transfer.includes(c);
}
const amOut = () => !!S?.out?.includes(S.you);
const anyMove = () => {
  const L = legal();
  return L.attack.length > 0 || Object.keys(L.defend).length > 0 || L.transfer.length > 0 || L.canTake || L.canDone;
};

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
  const me = S.you;
  const must = mustAct(S);
  const canAdd = !must && (L.attack.length > 0 || L.canDone);
  const g = $('game');
  g.classList.toggle('must-act', must);
  g.classList.toggle('can-add', canAdd);
  $('offline').hidden = !conn || conn.status === 'connected';

  // Header.
  const D = nameOf(S.defender);
  const A = nameOf(S.attacker);
  let title = '';
  let sub = '';
  if (amOut()) { title = "You're out: safe!"; sub = 'Watching the rest of the game'; }
  else if (!p) { title = ''; }
  else if (p.kind === 'lead') {
    title = S.attacker === me ? `Your attack on ${D}` : `${A} leads against ${S.defender === me ? 'you' : D}`;
    sub = S.attacker === me ? 'Play any card to start' : S.defender === me ? "Get ready to defend" : 'You can throw in once it starts';
  } else if (p.kind === 'defend') {
    if (S.defender === me) { title = 'Defend!'; sub = S.settings.transfer && L.transfer.length ? 'Beat each card, transfer, or take' : 'Beat each card or take them'; }
    else { title = `${D} is defending`; sub = L.attack.length ? 'You can throw in a matching rank' : 'Nothing to throw in right now'; }
  } else if (p.kind === 'throw') {
    if (S.defender === me) { title = 'All covered'; sub = 'Waiting for the attackers to finish'; }
    else { title = 'All covered'; sub = L.canDone ? 'Throw in a matching rank, or tap Done' : 'Waiting on the others'; }
  } else {
    if (S.defender === me) { title = "You're taking"; sub = 'The others can add extras first'; }
    else { title = `${D} is taking`; sub = L.canDone ? 'Throw in extras, or tap Done' : 'Waiting on the others'; }
  }
  $('turnText').textContent = title;
  $('subText').textContent = sub;

  const red = RED.has(S.trump);
  $('trumpChip').className = `trump-chip ${red ? 'red' : ''}`;
  $('trumpChip').innerHTML = `<span class="s">${SUIT_SYMBOL[S.trump]}</span>${S.deckCount ? `<small>${S.deckCount} left</small>` : '<small>deck empty</small>'}`;

  renderOthers();
  renderTable();
  renderInfo();
  renderHand();
  renderActions();
  renderTimer();
}

function renderOthers() {
  const n = S.order.length;
  const start = S.order.indexOf(S.you);
  const html = [];
  for (let k = 1; k < n; k++) {
    const pid = S.order[(start + k) % n];
    const pl = S.players.find((x) => x.id === pid);
    const tags = [];
    const place = S.out.indexOf(pid);
    if (place >= 0) tags.push(`<span class="tag">${ordinal(place + 1)}</span>`);
    else {
      if (pid === S.attacker) tags.push('<span class="tag att">Att</span>');
      if (pid === S.defender) tags.push(S.taking ? '<span class="tag take">Taking</span>' : '<span class="tag def">Def</span>');
      if (S.done.includes(pid)) tags.push('<span class="tag done">✓</span>');
    }
    const cls = ['opp', pid === S.attacker ? 'att' : '', pid === S.defender ? 'def' : '', S.pending?.actors.includes(pid) ? 'acting' : '', place >= 0 ? 'out' : ''].join(' ');
    html.push(`<div class="${cls}">${pl.bot ? BOT_ICON : ''}${escapeHtml(pl.name)} <span class="n">${pl.count}</span>${tags.join('')}</div>`);
  }
  $('others').innerHTML = html.join('');
}

function renderTable() {
  const L = legal();
  const targets = sel && L.defend[sel] ? new Set(L.defend[sel]) : new Set();
  const area = $('tableArea');
  area.classList.toggle('taking', !!S.taking);
  const vw = Math.min(window.innerWidth, 560);
  const cw = S.table.length > 4 ? Math.floor((vw - 70) / 5.2) : Math.floor((vw - 60) / 4.6);
  $('tableCards').style.setProperty('--cw', `${Math.max(40, Math.min(66, cw))}px`);
  if (!S.table.length) {
    $('tableCards').innerHTML = `<div class="table-empty">${S.attacker === S.you ? 'Pick a card from your hand to attack.' : `Waiting for <b>${escapeHtml(nameOf(S.attacker))}</b> to lead.`}</div>`;
    return;
  }
  $('tableCards').innerHTML = S.table.map((x, i) => `<div class="pair">${cardHtml(x.a, { trump: S.trump, cls: `att ${targets.has(i) ? 'target' : ''}`, attrs: { 'data-target': i } })}${x.d ? cardHtml(x.d, { trump: S.trump, cls: 'def' }) : ''}</div>`).join('');
}

function renderInfo() {
  const el = $('info');
  if (!S || S.phase !== 'playing') return (el.innerHTML = '');
  if (message) return (el.innerHTML = `<span class="${message.tone === 'err' ? 'err' : 'note'}">${escapeHtml(message.text)}</span>`);
  const L = legal();
  if (sel && L.defend[sel]?.length > 1) return (el.innerHTML = `<span class="note">Tap the glowing card you want to beat with ${cardLabel(sel)}</span>`);
  el.innerHTML = '';
}

function renderHand() {
  const hand = S.hand || [];
  const sorted = sortMode === 'rank' ? sortByRank(hand, S.trump) : sortBySuit(hand, S.trump);
  const L = legal();
  const active = anyMove() && !sentAt;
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
  $('handCount').textContent = `${hand.length} card${hand.length === 1 ? '' : 's'} · trumps ★`;
  if (!hand.length) {
    handEl.innerHTML = `<div class="hand-empty">${amOut() ? "No cards left. You're safe!" : 'No cards.'}</div>`;
    return;
  }
  handEl.innerHTML = sorted.map((c) => {
    const playable = isPlayable(c);
    const cls = [c === sel ? 'sel' : '', active && playable ? 'playable' : '', active && !playable && (L.attack.length || Object.keys(L.defend).length) ? 'dim' : ''].join(' ');
    return cardHtml(c, { trump: S.trump, cls });
  }).join('');
}

function renderActions() {
  const L = legal();
  const btns = [];
  if (sel && L.attack.includes(sel)) btns.push(`<button class="btn primary" data-do="attack">${S.table.length ? 'Throw in' : 'Play'} ${cardLabel(sel)}</button>`);
  if (sel && L.defend[sel]?.length === 1) btns.push(`<button class="btn primary" data-do="defend">Beat ${cardLabel(S.table[L.defend[sel][0]].a)}</button>`);
  if (sel && L.transfer.includes(sel)) btns.push(`<button class="btn transfer" data-do="transfer">Transfer → ${escapeHtml(nameOf(nextDefender()))}</button>`);
  if (L.canTake) btns.push(`<button class="btn take ${takeArmed ? 'armed' : ''}" data-do="take">${takeArmed ? 'Tap again to take' : 'Take'}</button>`);
  if (L.canDone) btns.push(`<button class="btn done" data-do="done">Done${S.taking ? '' : ' (bito)'}</button>`);
  if (!btns.length) {
    const hint = sentAt ? 'Sending…'
      : amOut() ? 'Enjoy the show'
        : anyMove() ? (S.defender === S.you ? 'Pick a card to beat with' : 'Pick a card to play')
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
  if (!el || !S || sentAt) return;
  const c = el.dataset.card;
  const L = legal();
  if (!isPlayable(c)) {
    if (S.defender === S.you && Object.keys(L.defend).length) say(`${cardLabel(c)} can't beat anything on the table.`);
    else if (L.attack.length && S.table.length) say('You can only throw in a rank that is already on the table.');
    sel = null;
    render();
    return;
  }
  if (sel === c) {
    // Second tap on the same card: do the obvious thing.
    if (L.attack.includes(c)) return send({ type: 'attack', card: c });
    if (L.defend[c]?.length === 1) return send({ type: 'defend', card: c, target: L.defend[c][0] });
    if (!L.defend[c] && L.transfer.includes(c)) return send({ type: 'transfer', card: c });
    return;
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
  const L = legal();
  switch (b.dataset.do) {
    case 'attack': return send({ type: 'attack', card: sel });
    case 'defend': return send({ type: 'defend', card: sel, target: L.defend[sel][0] });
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
