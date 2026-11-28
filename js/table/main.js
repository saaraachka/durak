// The table (TV) is the authoritative host: it owns the game state, checks
// every move with the pure engine, and sends each phone the public state plus
// that phone's own hand.

import { APP_ID, SOUNDS, SITE_ROOT, peerOptions } from '../config.js';
import { createSoundPlayer } from '../audio/player.js';
import { tableCues, ordinal } from '../audio/cues.js';
import { hostRoom } from '../net/room.js';
import { transportFromUrl } from '../net/transports.js';
import {
  createGame, addPlayer, renamePlayer, removePlayer, setSetting, startGame, act, timeout, resetToLobby,
  publicView, playerView, pending, restoreGame, timerLabel, MIN_PLAYERS, MAX_PLAYERS, TIMER_OPTIONS,
} from '../game/engine.js';
import { cardLabel, SUIT_SYMBOL, SUIT_NAME, RED } from '../game/cards.js';
import { chooseBotAction } from '../bot/bot.js';
import { cardHtml, backHtml, fanHtml, escapeHtml, BOT_ICON } from '../ui/card-view.js';
import qrcode from '../../vendor/qrcode.mjs';

const params = new URLSearchParams(location.search);
const forcedCode = params.get('code');
// Watch mode (?bots=2..6): an all-bot game for testing. No room, nothing saved.
const WATCH = Math.min(MAX_PLAYERS, Number(params.get('bots')) || 0) >= 2 ? Math.min(MAX_PLAYERS, Number(params.get('bots'))) : 0;
const STORE_KEY = `${APP_ID}:host${forcedCode ? ':' + forcedCode : ''}`;
const BOT_NAMES = ['Robo Ivan', 'Robo Olga', 'Robo Misha', 'Robo Katya', 'Robo Pasha', 'Robo Sveta'];
const OFFLINE_GRACE_MS = 120000; // a disconnected player the game is waiting on is timed out after this
const LINGER_MS = 2600; // how long a finished bout stays on the TV before it clears
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ state

let game = createGame();
let seats = {}; // clientId -> playerId
let nextPid = 0;
let room = null;
let deadline = 0; // when whoever we're waiting on times out (0 = never)
let deadlineSeq = -1;
let deadlineTotal = 0;
let warned = 0;

function save() {
  if (WATCH) return;
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ code: room?.code, game, seats, nextPid })); } catch {}
}
function load() {
  if (params.has('fresh')) return null;
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { return null; }
}

const playerOf = (pid) => game.players.find((p) => p.id === pid);
const nameOf = (pid) => playerOf(pid)?.name ?? 'Someone';
const isBot = (pid) => !!playerOf(pid)?.bot;
const clientOf = (pid) => Object.keys(seats).find((c) => seats[c] === pid);
const isOnline = (pid) => isBot(pid) || WATCH || !!(clientOf(pid) && room?.isConnected(clientOf(pid)));

// ------------------------------------------------------------------ boot

async function boot() {
  if (WATCH) return bootWatch();
  const saved = load();
  if (saved?.game) {
    game = restoreGame(saved.game);
    seats = saved.seats || {};
    nextPid = saved.nextPid || 0;
  }
  try {
    room = await hostRoom({
      appId: APP_ID,
      code: forcedCode || saved?.code,
      transport: transportFromUrl(location.search, peerOptions()),
      accept: (clientId) => {
        if (seats[clientId]) return true;
        if (game.phase !== 'lobby') return 'This game has already started. Ask the table to go back to the lobby to join.';
        if (game.players.length >= MAX_PLAYERS) return `The table is full (${MAX_PLAYERS} players).`;
        return true;
      },
    });
  } catch (e) {
    $('boot').textContent = `Couldn't open the room: ${e.message}. Check your internet connection and reload.`;
    $('boot').classList.add('error');
    return;
  }
  $('boot').hidden = true;
  room.on('join', onJoin);
  room.on('leave', () => commit());
  room.on('message', onMessage);
  room.on('status', (s) => {
    $('netStatus').hidden = s === 'online';
    $('netStatus').textContent = 'Reconnecting to the internet… players already in can keep playing';
  });
  setupLobby();
  commit();
  setInterval(tick, 250);
}

function bootWatch() {
  $('boot').hidden = true;
  for (let i = 0; i < WATCH; i++) game = addPlayer(game, { id: `b${i + 1}`, name: BOT_NAMES[i], bot: 'normal' });
  game = setSetting(game, 'transfer', params.get('transfer') === '1');
  game = setSetting(game, 'fullDeck', params.get('deck') === '52');
  setupLobbyControls();
  $('sideCode').textContent = 'watch mode';
  game = startGame(game).state;
  commit();
  setInterval(tick, 250);
}

// ------------------------------------------------------------------ network

function onJoin(clientId, hello) {
  const name = hello?.name;
  if (!seats[clientId]) {
    const pid = `p${++nextPid}`;
    seats[clientId] = pid;
    game = addPlayer(game, { id: pid, name });
  } else if (name && name !== nameOf(seats[clientId])) {
    game = renamePlayer(game, seats[clientId], name);
  }
  commit();
}

function onMessage(clientId, msg) {
  const pid = seats[clientId];
  if (!pid || !msg) return;
  switch (msg.type) {
    case 'act': {
      const r = act(game, pid, sanitize(msg.action));
      if (!r.ok) {
        room.send(clientId, { type: 'error', message: r.error });
        sendState(clientId); // resync their view
        return;
      }
      game = r.state;
      commit();
      break;
    }
    case 'sync':
      sendState(clientId);
      break;
    case 'leave':
      if (game.phase === 'lobby') {
        game = removePlayer(game, pid);
        delete seats[clientId];
        room.kick(clientId, 'You left the table.');
        commit();
      }
      break;
  }
}

function sanitize(a) {
  if (!a || typeof a !== 'object') return null;
  const card = typeof a.card === 'string' && /^\d{1,2}[SCDH]$/.test(a.card) ? a.card : undefined;
  return { type: String(a.type || ''), card, target: Number.isInteger(a.target) ? a.target : undefined };
}

function sendState(clientId) {
  const pid = seats[clientId];
  if (!pid || !room) return;
  room.send(clientId, { type: 'state', state: playerView(game, pid), remainingMs: deadline ? Math.max(0, deadline - Date.now()) : null, totalMs: deadlineTotal });
}

/** After every change: clock, save, redraw, tell every phone, nudge the bots. */
function commit() {
  updateDeadline();
  save();
  render();
  if (room) for (const c of Object.keys(seats)) sendState(c);
  scheduleBots();
}

// ------------------------------------------------------------------ clock

function updateDeadline() {
  if (game.seq === deadlineSeq) return;
  deadlineSeq = game.seq;
  warned = 0;
  const p = pending(game);
  const t = game.settings.timer;
  if (!p || !p.actors.length) { deadline = 0; deadlineTotal = 0; return; }
  if (t) {
    deadlineTotal = t * 1000;
    deadline = Date.now() + deadlineTotal;
  } else if (p.actors.every((a) => !isOnline(a))) {
    // No timer, but everyone we're waiting on is offline: don't stall forever.
    deadlineTotal = OFFLINE_GRACE_MS;
    deadline = Date.now() + OFFLINE_GRACE_MS;
  } else {
    deadline = 0;
    deadlineTotal = 0;
  }
}

function tick() {
  // A player dropping offline with the timer off starts the grace clock.
  if (game.phase === 'playing' && !game.settings.timer && !deadline) {
    const p = pending(game);
    if (p?.actors.length && p.actors.every((a) => !isOnline(a))) {
      deadlineSeq = -1;
      updateDeadline();
    }
  }
  if (deadline && game.phase === 'playing') {
    const left = deadline - Date.now();
    if (left <= 0) {
      deadline = 0;
      game = timeout(game);
      commit();
      return;
    }
    const secs = Math.ceil(left / 1000);
    if (game.settings.timer && secs <= 5 && warned !== secs && secs % 2 === 1) {
      warned = secs;
      sfx.play('timerWarning');
    }
  }
  renderClock();
}

function renderClock() {
  const el = $('clock');
  if (!deadline || game.phase !== 'playing') return (el.hidden = true);
  const secs = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  el.hidden = false;
  el.textContent = secs >= 60 ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : `0:${String(secs).padStart(2, '0')}`;
  el.classList.toggle('low', secs <= 5);
  el.title = game.settings.timer ? '' : 'Waiting on a disconnected player';
}

// ------------------------------------------------------------------ bots

let botTimer = null;
let botSeq = -1;
function scheduleBots() {
  if (game.phase !== 'playing') return;
  const p = pending(game);
  const bot = p?.actors.find(isBot);
  if (!bot || botSeq === game.seq) return;
  botSeq = game.seq;
  clearTimeout(botTimer);
  // Unhurried, roughly human pace (and never during the end-of-bout pause).
  const base = (p.kind === 'lead' ? 2400 : p.kind === 'defend' ? 2800 : 2000) + Math.max(0, lingerUntil - Date.now());
  botTimer = setTimeout(() => {
    if (game.seq !== botSeq || game.phase !== 'playing') return;
    const a = chooseBotAction(game, bot);
    if (!a) return;
    const r = act(game, bot, a);
    if (r.ok) game = r.state;
    commit();
  }, base + Math.random() * 1200);
}

// ------------------------------------------------------------------ lobby

function setupLobby() {
  setupLobbyControls();
  if (!room) return;
  const url = new URL('../play/', location.href);
  url.searchParams.set('room', room.code);
  if (params.get('net') === 'local') url.searchParams.set('net', 'local');
  if (params.get('relay') === '1') url.searchParams.set('relay', '1');
  const qr = qrcode(0, 'M');
  qr.addData(url.href);
  qr.make();
  $('qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true, alt: `Join link ${url.href}` });
  const short = new URL('../play/', location.href);
  $('joinUrl').textContent = short.host + short.pathname;
  $('roomCode').innerHTML = [...room.code].map((c) => `<span>${c}</span>`).join('');
  $('sideCode').textContent = room.code;
}

function setupLobbyControls() {
  const timerButtons = TIMER_OPTIONS.map((s) => `<button role="radio" data-s="${s}">${timerLabel(s)}</button>`).join('');
  $('timerOptions').innerHTML = timerButtons;
  $('gameTimerOptions').innerHTML = timerButtons;
  for (const id of ['timerOptions', 'gameTimerOptions']) {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button[data-s]');
      if (!b) return;
      game = setSetting(game, 'timer', Number(b.dataset.s));
      deadlineSeq = -1;
      commit();
    });
  }
  $('transferOptions').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    game = setSetting(game, 'transfer', b.dataset.v === '1');
    commit();
  });
  $('deckOptions').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    game = setSetting(game, 'fullDeck', b.dataset.v === '1');
    commit();
  });
  $('addBotBtn').addEventListener('click', () => {
    if (game.players.length >= MAX_PLAYERS) return;
    const used = new Set(game.players.map((p) => p.name));
    const name = BOT_NAMES.find((n) => !used.has(n)) || 'Robo';
    game = addPlayer(game, { id: `p${++nextPid}`, name, bot: 'normal' });
    commit();
  });
  $('lobbyPlayers').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-kick]');
    if (!b) return;
    const pid = b.dataset.kick;
    const c = clientOf(pid);
    if (c) { room?.kick(c, 'The table removed you.'); delete seats[c]; }
    game = removePlayer(game, pid);
    commit();
  });
  $('startBtn').addEventListener('click', () => {
    enableSound();
    const r = startGame(game);
    if (!r.ok) return banner(r.error, 'bad');
    game = r.state;
    requestWakeLock();
    commit();
  });
  $('resetBtn').addEventListener('click', () => {
    if (!confirmTwice($('resetBtn'), 'Tap again for a new code')) return;
    try { localStorage.removeItem(STORE_KEY); } catch {}
    const u = new URL(location.href);
    u.searchParams.set('fresh', '1');
    location.replace(u.href);
  });
  $('nextGameBtn').addEventListener('click', () => {
    const r = startGame(game);
    if (r.ok) { game = r.state; commit(); }
  });
  $('toLobbyBtn').addEventListener('click', () => { game = resetToLobby(game); commit(); });
  $('menuBtn').addEventListener('click', () => {
    if (!confirmTwice($('menuBtn'), 'Tap again: end this game')) return;
    $('settingsPanel').hidden = true;
    game = resetToLobby(game);
    commit();
  });
  $('settingsBtn').addEventListener('click', () => {
    const p = $('settingsPanel');
    p.hidden = !p.hidden;
    $('settingsBtn').setAttribute('aria-expanded', String(!p.hidden));
    clearTimeout(p._t);
    if (!p.hidden) p._t = setTimeout(() => (p.hidden = true), 10000);
  });
}

/** Destructive buttons need a second tap within 4 seconds. */
function confirmTwice(btn, armedText) {
  if (btn.dataset.armed) {
    delete btn.dataset.armed;
    btn.textContent = btn.dataset.label;
    return true;
  }
  btn.dataset.label = btn.textContent;
  btn.dataset.armed = '1';
  btn.textContent = armedText;
  setTimeout(() => {
    if (!btn.dataset.armed) return;
    delete btn.dataset.armed;
    btn.textContent = btn.dataset.label;
  }, 4000);
  return false;
}

let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && game.phase !== 'lobby') requestWakeLock();
});
document.addEventListener('click', requestWakeLock, { once: true });

// ------------------------------------------------------------------ render

let lastView = null;
let lastTableCards = new Set();
let lingerUntil = 0; // finished bout stays visible until then
let lingerPairs = null;
let lingerLabel = '';
let lingerTimer = null;

function render() {
  const v = publicView(game);
  // A bout just ended: keep its cards on the TV for a moment with the outcome,
  // so everyone sees what happened before the next bout starts.
  const e = v.lastEvent;
  if (lastView && e && e.seq !== lastView.lastEvent?.seq && (e.type === 'beaten' || e.type === 'took') && !e.gameOver) {
    lingerPairs = lastView.table?.length ? lastView.table : null;
    lingerLabel = e.type === 'beaten' ? `Bito: ${nameOf(e.pid)} beat it all` : `${nameOf(e.pid)} takes ${e.cards.length}`;
    lingerUntil = Date.now() + LINGER_MS;
    clearTimeout(lingerTimer);
    lingerTimer = setTimeout(() => { lingerUntil = 0; render(); }, LINGER_MS);
  }
  if (v.table?.length) lingerUntil = 0; // someone already led; show the new bout
  const inLobby = v.phase === 'lobby';
  $('lobby').hidden = !inLobby || WATCH;
  $('game').hidden = inLobby;
  if (inLobby) renderLobby(v);
  else renderGame(v);
  renderGameOver(v);
  announce(lastView, v);
  for (const c of tableCues(lastView, v)) sfx.play(c.sound, { delay: c.delay ?? 0 });
  lastView = v;
}

function setSeg(id, value) {
  for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.v === value || b.dataset.s === value));
}

function renderLobby(v) {
  const n = v.players.length;
  $('playerCount').textContent = `${n}/${MAX_PLAYERS}`;
  const rows = v.players.map((p) => {
    const online = isOnline(p.id);
    const icon = p.bot ? BOT_ICON : `<span class="dot ${online ? 'on' : 'off'}"></span>`;
    const score = p.losses ? `<span class="score">durak ×${p.losses}</span>` : '';
    return `<li class="${p.bot ? 'bot-row' : ''}">${icon}<span class="pname">${escapeHtml(p.name)}</span>${score}<button class="kick" data-kick="${p.id}" aria-label="Remove ${escapeHtml(p.name)}">✕</button></li>`;
  });
  if (n < MIN_PLAYERS) rows.push(`<li class="empty">Waiting for players…</li>`);
  const html = rows.join('');
  if ($('lobbyPlayers').dataset.html !== html) {
    $('lobbyPlayers').innerHTML = html;
    $('lobbyPlayers').dataset.html = html;
  }
  setSeg('transferOptions', v.settings.transfer ? '1' : '0');
  setSeg('deckOptions', v.settings.fullDeck ? '1' : '0');
  setSeg('timerOptions', String(v.settings.timer));
  $('addBotBtn').disabled = n >= MAX_PLAYERS;
  $('startBtn').disabled = n < MIN_PLAYERS;
  $('lobbyHint').textContent = n < MIN_PLAYERS
    ? 'Durak needs 2 to 6 players. Short on people? Add a bot.'
    : 'Whoever holds the lowest trump leads.';
}

function roleBadges(v, pid) {
  const b = [];
  const place = v.out.indexOf(pid);
  if (place >= 0) return `<span class="role out">Out · ${ordinal(place + 1)}</span>`;
  if (pid === v.attacker) b.push('<span class="role att">Attacking</span>');
  if (pid === v.defender) b.push(v.taking ? '<span class="role take">Taking</span>' : '<span class="role def">Defending</span>');
  if (v.done.includes(pid)) b.push('<span class="role done">✓ Done</span>');
  return b.join('');
}

function seatHtml(v, pid, cls = '') {
  const p = v.players.find((x) => x.id === pid);
  if (!p) return '';
  const icon = p.bot ? BOT_ICON : `<span class="dot ${isOnline(pid) ? 'on' : 'off'}"></span>`;
  const acting = !!v.pending?.actors.includes(pid);
  const count = p.count ? `${p.count} card${p.count === 1 ? '' : 's'}` : 'no cards';
  return {
    cls: [cls, acting ? 'acting' : '', isOnline(pid) ? '' : 'offline', v.out.includes(pid) ? 'is-out' : ''].filter(Boolean).join(' '),
    html: `<div class="who"><div class="name">${icon}<span>${escapeHtml(p.name)}</span></div>`
      + `<div class="meta">${roleBadges(v, pid)}<span>${count}</span>${p.losses ? `<span>· durak ×${p.losses}</span>` : ''}</div></div>`
      + fanHtml(p.count),
  };
}

function renderGame(v) {
  // Bottom: whoever is attacking. Top: who they're attacking. Everyone else
  // down the right side, in seating order starting after the defender.
  const bottom = seatHtml(v, v.attacker);
  const top = seatHtml(v, v.defender);
  $('seatBottom').className = `seat seat-bottom ${bottom.cls}`;
  $('seatBottom').innerHTML = bottom.html;
  $('seatTop').className = `seat seat-top ${top.cls}`;
  $('seatTop').innerHTML = top.html;

  const n = v.order.length;
  const start = v.order.indexOf(v.defender);
  const others = [];
  for (let k = 1; k < n; k++) {
    const pid = v.order[(start + k) % n];
    if (pid !== v.attacker && pid !== v.defender) others.push(pid);
  }
  $('sideSeats').innerHTML = others.length
    ? '<h4>Around the table</h4>' + others.map((pid) => {
      const s = seatHtml(v, pid);
      return `<div class="side-seat ${s.cls}">${s.html}</div>`;
    }).join('')
    : '';

  renderFelt(v);
  renderStatus(v);
  $('rulesTag').textContent = `${v.settings.transfer ? 'Perevodnoy' : 'Podkidnoy'} · ${v.settings.fullDeck ? '52' : '36'} cards`;
  setSeg('gameTimerOptions', String(v.settings.timer));
}

function renderFelt(v) {
  const trump = v.trump;
  // Deck with the trump card turned sideways underneath.
  let deck = '';
  if (v.deckCount > 0) {
    deck += cardHtml(v.trumpCard, { trump, cls: 'trump-card' });
    const stack = Math.min(3, v.deckCount - 1);
    for (let i = 0; i < stack; i++) deck += backHtml('stack');
    deck += `<div class="count">${v.deckCount}</div>`;
  } else {
    deck = '<div class="empty-deck">Deck<br>empty</div>';
  }
  $('deck').innerHTML = deck;
  const red = RED.has(trump);
  $('trumpInfo').innerHTML = `<span class="suit ${red ? 'red' : 'black'}">${SUIT_SYMBOL[trump]}</span><span>Trump<b>${SUIT_NAME[trump]}</b></span>`;

  // Attack/defense pairs (or the bout that just ended, briefly).
  const lingering = lingerUntil > Date.now() && lingerPairs && !v.table.length;
  const shown = lingering ? lingerPairs : v.table;
  const now = new Set();
  const pairs = shown.map((x) => {
    now.add(x.a);
    if (x.d) now.add(x.d);
    const fa = lastTableCards.has(x.a) ? '' : 'fresh';
    const fd = x.d && !lastTableCards.has(x.d) ? 'fresh' : '';
    return `<div class="pair">${cardHtml(x.a, { cls: `att ${fa}` })}${x.d ? cardHtml(x.d, { cls: `def ${fd}` }) : ''}</div>`;
  });
  lastTableCards = now;
  const el = $('tableCards');
  el.classList.toggle('taking', !!v.taking);
  el.classList.toggle('lingering', !!lingering);
  if (lingering) {
    el.innerHTML = pairs.join('') + `<div class="linger-label">${escapeHtml(lingerLabel)}</div>`;
  } else if (!pairs.length && v.phase === 'playing') {
    el.innerHTML = `<p class="hint"><b>${escapeHtml(nameOf(v.attacker))}</b> leads against <b>${escapeHtml(nameOf(v.defender))}</b></p>`;
  } else {
    el.innerHTML = pairs.join('');
  }

  // Discard pile ("bito").
  const d = Math.min(3, Math.ceil(v.discard / 4));
  $('discard').innerHTML = v.discard
    ? Array.from({ length: d }, () => backHtml()).join('') + `<div class="lbl">Bito · ${v.discard}</div>`
    : '<div class="lbl">Bito</div>';
}

function renderStatus(v) {
  const p = v.pending;
  const A = `<em>${escapeHtml(nameOf(v.attacker))}</em>`;
  const D = `<em>${escapeHtml(nameOf(v.defender))}</em>`;
  let s = '';
  if (v.phase === 'over') s = 'Game over';
  else if (!p) s = '';
  else if (p.kind === 'lead') s = `${A} leads the attack on ${D}`;
  else if (p.kind === 'defend') s = `${D} is defending · others can throw in matching ranks`;
  else if (p.kind === 'throw') s = `All covered · waiting for ${p.actors.map((a) => `<em>${escapeHtml(nameOf(a))}</em>`).join(', ')} to throw in or tap Done`;
  else s = `${D} is taking · waiting for ${p.actors.map((a) => `<em>${escapeHtml(nameOf(a))}</em>`).join(', ')} to add extras or tap Done`;
  $('status').innerHTML = s;
}

function renderGameOver(v) {
  const over = v.phase === 'over';
  $('gameOver').hidden = !over;
  if (!over) return;
  const durak = v.durak;
  $('goCards').textContent = durak ? '🃏' : '🤝';
  $('goTitle').textContent = durak ? `${nameOf(durak)} is the durak!` : 'A draw: nobody is the durak';
  $('goText').textContent = durak ? 'Last one holding cards. Deal again?' : 'The last players went out on the same bout.';
  const rows = v.out.map((pid, i) => `<tr><td>${ordinal(i + 1)}</td><td>${escapeHtml(nameOf(pid))}</td><td>${v.players.find((p) => p.id === pid)?.losses ?? 0}</td></tr>`);
  if (durak) rows.push(`<tr class="durak"><td>Durak</td><td>${escapeHtml(nameOf(durak))}</td><td>${v.players.find((p) => p.id === durak)?.losses ?? 0}</td></tr>`);
  $('goRows').innerHTML = rows.join('');
}

// ------------------------------------------------------------------ banners

let bannerTimer = null;
function banner(text, tone = '') {
  const el = $('banner');
  el.textContent = text;
  el.className = `banner show ${tone}`;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => (el.className = `banner ${tone}`), 2400);
}

function announce(prev, v) {
  const e = v.lastEvent;
  if (!prev || !e || e.seq === prev.lastEvent?.seq || v.phase === 'lobby') return;
  const n = (pid) => nameOf(pid);
  switch (e.type) {
    case 'start':
      banner(`${n(e.pid)} leads · ${e.trump ? 'lowest trump' : 'lowest card'} ${cardLabel(e.card)}`, 'good');
      break;
    case 'transfer':
      banner(`${n(e.pid)} transfers to ${n(e.to)}!`, 'good');
      break;
    case 'take':
      banner(e.timedOut ? `${n(e.pid)} ran out of time and takes` : `${n(e.pid)} takes`, 'bad');
      break;
    case 'beaten':
    case 'took':
      if (!e.gameOver && e.out?.length) banner(`${e.out.map(n).join(' and ')} ${e.out.length > 1 ? 'are' : 'is'} out of cards!`, 'good');
      break;
  }
}

// ------------------------------------------------------------------ sound

const sfx = createSoundPlayer({ manifest: SOUNDS, baseUrl: SITE_ROOT, where: 'table', storageKey: `${APP_ID}:sound:table` });

async function enableSound() {
  await sfx.unlock();
  renderSoundCtl();
}
function renderSoundCtl() {
  const ctl = $('soundCtl');
  ctl.classList.toggle('locked', !sfx.unlocked);
  ctl.classList.toggle('muted', sfx.unlocked && sfx.muted);
  $('soundBtn').title = !sfx.unlocked ? 'Enable sound' : sfx.muted ? 'Unmute' : 'Mute';
  $('volume').value = String(sfx.volume);
}
$('soundBtn').addEventListener('click', async () => {
  if (!sfx.unlocked) { await enableSound(); sfx.setMuted(false); }
  else sfx.setMuted(!sfx.muted);
  renderSoundCtl();
  sfx.play('place');
});
$('volume').addEventListener('input', (e) => sfx.setVolume(Number(e.target.value)));
$('volume').addEventListener('change', () => sfx.play('place'));
function firstTap(e) {
  if (e.target.closest?.('#soundBtn')) return;
  window.removeEventListener('pointerdown', firstTap, true);
  enableSound();
}
window.addEventListener('pointerdown', firstTap, true);
renderSoundCtl();
window.__sounds = sfx;

boot();
