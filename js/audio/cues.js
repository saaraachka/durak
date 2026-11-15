// Which sound (and haptic) goes with which change in the game. Pure: compares
// the previous and next view and returns a list of cues, so it is unit-tested
// and bot moves sound exactly like human ones.

const newEvent = (prev, next) => next?.lastEvent && next.lastEvent.seq !== prev?.lastEvent?.seq ? next.lastEvent : null;

/** Cues for the TV, from two public views. */
export function tableCues(prev, next) {
  if (!next) return [];
  const out = [];
  if (prev?.phase === 'lobby' && next.phase === 'lobby') {
    if (next.players.length > prev.players.length) out.push({ sound: 'playerJoin' });
    else if (next.players.length < prev.players.length) out.push({ sound: 'playerLeave' });
  }
  if (next.phase === 'playing' && (prev?.phase !== 'playing' || prev.gameNumber !== next.gameNumber)) {
    out.push({ sound: 'gameStart' });
    return out;
  }
  const e = prev ? newEvent(prev, next) : null;
  if (!e) return out;
  switch (e.type) {
    case 'lead': case 'throw': case 'defend': out.push({ sound: 'place' }); break;
    case 'transfer': out.push({ sound: 'place' }, { sound: 'turnStart', delay: 0.12 }); break;
    case 'beaten': out.push({ sound: 'roundWon' }); break;
    case 'took': out.push({ sound: 'draw' }); break;
  }
  if (e.out?.length) out.push({ sound: 'playerOut', delay: 0.35 });
  if (e.gameOver) out.push({ sound: 'roundOver', delay: 0.8 });
  return out;
}

/** Is this phone the one the game is waiting on to lead or defend? */
export function mustAct(v) {
  const p = v?.pending;
  return !!p && (p.kind === 'lead' || p.kind === 'defend') && p.actors.includes(v.you);
}

/** Cues for one phone, from two player views. */
export function phoneCues(prev, next) {
  if (!next || next.phase !== 'playing' && next.phase !== 'over') return [];
  const out = [];
  if (mustAct(next) && !(mustAct(prev) && prev.pending.kind === next.pending.kind && prev.bout === next.bout)) {
    out.push({ sound: 'yourTurn', haptic: 'turn', flash: true, flashText: next.pending.kind === 'lead' ? 'Your attack' : 'Defend!' });
  }
  const e = prev ? newEvent(prev, next) : null;
  if (e && (e.type === 'beaten' || e.type === 'took') && e.drew?.[next.you]) out.push({ sound: 'drew', haptic: 'tick', delay: 0.2 });
  if (e?.out?.includes(next.you)) out.push({ sound: 'won', haptic: 'triple' });
  if (e?.gameOver && e.durak === next.you) out.push({ haptic: 'double' });
  return out;
}

export function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
