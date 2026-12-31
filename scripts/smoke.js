#!/usr/bin/env node
/**
 * Post-deploy smoke test: create a room, join it, start a game and play turns
 * against a *running* server (local or Render).
 *
 *   npm run smoke                          # http://127.0.0.1:8080
 *   npm run smoke -- https://host.onrender.com
 *
 * Exits 0 on success, 1 on failure — suitable as a Render post-deploy check.
 */
const WebSocket = require('ws');

const target = process.argv[2] || process.env.LUDO_URL || 'http://127.0.0.1:8080';
const httpUrl = target.replace(/^ws/, 'http').replace(/\/$/, '');
const wsUrl = httpUrl.replace(/^http/, 'ws');

const step = (label) => console.log('  · ' + label);

/** Connect and keep a permanent inbox so no broadcast is ever dropped. */
function open() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws._inbox = [];
    ws.on('message', (buf) => {
      try { ws._inbox.push(JSON.parse(buf.toString())); } catch (e) { /* ignore */ }
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

/** Resolve with the first queued message matching `match`, waiting if needed. */
function next(ws, match, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const poll = () => {
      const i = ws._inbox.findIndex(match);
      if (i >= 0) return resolve(ws._inbox.splice(0, i + 1).pop());
      if (Date.now() > deadline) return reject(new Error('timed out waiting for a matching message'));
      setTimeout(poll, 25);
    };
    poll();
  });
}

const send = (ws, obj) => ws.send(JSON.stringify(obj));

const legalTokens = (state, seat) => state.players[seat].toks
  .map((prog, i) => ({ prog, i }))
  .filter(({ prog }) => (prog < 0 ? state.dice === 6 : prog + state.dice <= 56))
  .map(({ i }) => i);

(async () => {
  console.log('Axzora Ludo smoke test → ' + httpUrl);

  const healthRes = await fetch(httpUrl + '/health');
  if (!healthRes.ok) throw new Error('/health returned HTTP ' + healthRes.status);
  const health = await healthRes.json();
  step('health ok=' + health.ok + ' version=' + health.version + ' rooms=' + health.rooms);
  if (!health.ok) throw new Error('/health did not report ok');

  const host = await open();
  send(host, { t: 'create', name: 'smoke-host', stake: 5 });
  const joined = await next(host, (m) => m.t === 'joined');
  step('room created: ' + joined.code);

  const guest = await open();
  send(guest, { t: 'join', code: joined.code, name: 'smoke-guest' });
  const guestJoined = await next(guest, (m) => m.t === 'joined');
  step('second player seated at seat ' + guestJoined.seat);

  send(host, { t: 'start', fillAI: true });
  let state = await next(host, (m) => m.t === 'state' && m.phase === 'await_roll');
  step('game started with ' + state.players.length + ' players, pot ' + state.pot);

  // Drop states queued before the game started so the loop only sees fresh ones.
  host._inbox = host._inbox.filter((m) => m.t !== 'state');

  const clients = [host, guest];
  for (let turn = 0; turn < 12 && state.phase !== 'over'; turn++) {
    const seat = state.turn;
    const client = clients[seat];
    if (!client) {
      // AI seat: wait until the turn passes to another seat or the game ends.
      state = await next(host, (m) => m.t === 'state' && m.phase !== 'resolving' && (m.turn !== seat || m.phase === 'over'));
      continue;
    }
    if (state.phase === 'await_roll') {
      send(client, { t: 'roll' });
      // Rolling a 6 transitions to await_move for the same seat; a no-move roll
      // transitions through resolving -> await_roll on the next seat.
      state = await next(host, (m) => m.t === 'state' && (
        m.phase === 'await_move' || m.phase === 'over' || (m.phase === 'await_roll' && m.turn !== seat)
      ));
    } else if (state.phase === 'await_move') {
      const legal = legalTokens(state, seat);
      if (!legal.length) throw new Error('await_move received with no legal tokens');
      send(client, { t: 'move', ti: legal[0] });
      state = await next(host, (m) => m.t === 'state' && (m.phase === 'await_roll' || m.phase === 'over'));
    } else if (state.phase === 'resolving') {
      state = await next(host, (m) => m.t === 'state' && m.phase !== 'resolving');
    } else {
      break;
    }
  }
  step('played turns until phase=' + state.phase + ', dice=' + state.dice);
  if (state.phase === 'lobby') throw new Error('game never left the lobby');

  host.close();
  guest.close();
  console.log('Smoke test passed.');
  process.exit(0);
})().catch((error) => {
  console.error('Smoke test FAILED: ' + error.message);
  process.exit(1);
});
