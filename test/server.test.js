/**
 * End-to-end protocol & regression tests: a real HTTP + WebSocket server,
 * real clients, a full 4-player game, plus blocker/security regressions.
 * Run with `npm test`.
 *
 * The server auto-listens on require, so PORT=0 (an ephemeral port) is set
 * before the module is loaded.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const G = require('../game');

process.env.PORT = '0';
const app = require('../server');

const baseUrl = () => 'http://127.0.0.1:' + app.server.address().port;
const wsUrl = () => 'ws://127.0.0.1:' + app.server.address().port;

function httpReq(method, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(baseUrl() + reqPath, { method }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function connect(options) {
  const ws = new WebSocket(wsUrl(), options);
  await once(ws, 'open');
  const inbox = [];
  const waiters = [];
  ws.on('message', (buf) => {
    const msg = JSON.parse(buf.toString());
    // Hand the message straight to a waiting assertion; otherwise queue it. A
    // message must never do both, or assertions see it twice.
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) { const [w] = waiters.splice(i, 1); w.resolve(msg); return; }
    inbox.push(msg);
  });
  const api = {
    ws,
    inbox,
    /** Resolve with the next message satisfying `match` (also checks the inbox). */
    next(match, timeout = 3000) {
      const found = inbox.find(match);
      if (found) { inbox.splice(inbox.indexOf(found), 1); return Promise.resolve(found); }
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve };
        waiters.push(waiter);
        setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) { waiters.splice(i, 1); reject(new Error('timeout waiting for message')); }
        }, timeout).unref();
      });
    },
    state(predicate = () => true, timeout) {
      return api.next((m) => m.t === 'state' && predicate(m), timeout);
    },
    send(obj) { ws.send(JSON.stringify(obj)); },
    /** Drop queued messages so the next wait sees only fresh state. */
    drain() { inbox.length = 0; },
    close() { try { ws.close(); } catch (e) {} }
  };
  return api;
}

test.after(() => app.stop());

/** Wait until the room state actually advances to an actionable phase (skipping resolving). */
async function waitAdvance(client, prev) {
  for (let i = 0; i < 20; i++) {
    const m = await client.state(() => true, 5000);
    if (m.phase !== 'lobby' && m.phase !== 'resolving' && (m.phase !== prev.phase || m.turn !== prev.turn || m.dice !== prev.dice)) return m;
  }
  throw new Error('room state did not advance');
}

test('GET/HEAD/OPTIONS /health supports CORS and query params; POST is 405', async () => {
  const getRes = await httpReq('GET', '/health?check=1');
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers['access-control-allow-origin'], '*');
  assert.match(getRes.headers['access-control-allow-methods'], /GET/);
  assert.match(getRes.headers['access-control-allow-methods'], /OPTIONS/);
  const json = JSON.parse(getRes.body);
  assert.equal(json.ok, true);
  assert.equal(typeof json.version, 'string');
  assert.ok(json.uptime >= 0);

  const headRes = await httpReq('HEAD', '/health');
  assert.equal(headRes.status, 200);
  assert.equal(headRes.body, '');
  assert.equal(headRes.headers['access-control-allow-origin'], '*');

  const optRes = await httpReq('OPTIONS', '/health');
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers['access-control-allow-origin'], '*');

  const postRes = await httpReq('POST', '/health');
  assert.equal(postRes.status, 405);
});

test('B3: malformed URL GET /% returns 400 without crashing server, static sets security headers', async () => {
  const bad = await httpReq('GET', '/%');
  assert.equal(bad.status, 400);
  assert.equal(bad.headers['x-content-type-options'], 'nosniff');

  // Server must still be alive and serving static HTML with security headers.
  const idx = await httpReq('GET', '/');
  assert.equal(idx.status, 200);
  assert.equal(idx.headers['x-content-type-options'], 'nosniff');
  assert.equal(idx.headers['x-frame-options'], 'SAMEORIGIN');

  const traversal = await httpReq('GET', '/..%2Fpackage.json');
  assert.equal(traversal.status, 403);

  const nullByte = await httpReq('GET', '/%00');
  assert.equal(nullByte.status, 400);
  const stillAlive = await httpReq('GET', '/health');
  assert.equal(stillAlive.status, 200);
});

test('B1: double-roll during 700ms resolving window is rejected and turn advances once', async () => {
  const origRoll = G.rollDice;
  G.rollDice = () => 3; // deterministic no-move roll from yard
  const a = await connect();
  const b = await connect();
  try {
    a.send({ t: 'create', name: 'A' });
    const { code } = await a.next((m) => m.t === 'joined');
    b.send({ t: 'join', code, name: 'B' });
    await b.next((m) => m.t === 'joined');

    a.send({ t: 'start', fillAI: false });
    await a.state((m) => m.phase === 'await_roll');
    a.drain();

    // First roll transitions immediately to resolving with dice=3.
    a.send({ t: 'roll' });
    const resolving = await a.state((m) => m.phase === 'resolving');
    assert.equal(resolving.turn, 0);
    assert.equal(resolving.dice, 3);

    // Attempt double-roll cheat during the 700ms resolving window.
    G.rollDice = () => 6;
    a.send({ t: 'roll' });
    const err = await a.next((m) => m.t === 'error');
    assert.match(err.msg, /cannot roll/i);

    // Turn must advance cleanly to seat 1 (not re-rolled to 6, not double-skipped).
    const nextState = await a.state((m) => m.phase === 'await_roll', 2500);
    assert.equal(nextState.turn, 1);
    assert.equal(nextState.dice, 0);
  } finally {
    G.rollDice = origRoll;
    a.close();
    b.close();
  }
});

test('B4: active player disconnecting during await_move hands turn to AI without deadlocking', async () => {
  const origRoll = G.rollDice;
  G.rollDice = () => 6; // force a 6 so active player enters await_move
  const a = await connect();
  const b = await connect();
  try {
    a.send({ t: 'create', name: 'A' });
    const { code } = await a.next((m) => m.t === 'joined');
    b.send({ t: 'join', code, name: 'B' });
    await b.next((m) => m.t === 'joined');

    a.send({ t: 'start', fillAI: false });
    await b.state((m) => m.phase === 'await_roll');
    b.drain();

    a.send({ t: 'roll' });
    const awaitMove = await b.state((m) => m.phase === 'await_move');
    assert.equal(awaitMove.turn, 0);
    assert.equal(awaitMove.dice, 6);

    // Seat 0 disconnects mid-turn during await_move; next AI bonus roll will be 2 -> moves & passes turn.
    G.rollDice = () => 2;
    a.close();

    // AI must execute the pending move (moving a token out of yard to prog 0) and continue play.
    const moved = await b.state((m) => m.players[0].ai === true && m.players[0].toks.some((t) => t >= 0), 3000);
    assert.equal(moved.players[0].ai, true);
    assert.ok(moved.players[0].toks.some((t) => t >= 0), 'AI moved a token out of the yard');
  } finally {
    G.rollDice = origRoll;
    a.close();
    b.close();
  }
});

test('B5: lobby disconnect re-seats surviving players and notifies new host', async () => {
  const a = await connect();
  const b = await connect();
  const c = await connect();
  try {
    a.send({ t: 'create', name: 'HostA' });
    const { code } = await a.next((m) => m.t === 'joined');
    b.send({ t: 'join', code, name: 'GuestB' });
    const bJoin1 = await b.next((m) => m.t === 'joined');
    assert.equal(bJoin1.seat, 1);
    assert.equal(bJoin1.host, false);

    c.send({ t: 'join', code, name: 'GuestC' });
    const cJoin1 = await c.next((m) => m.t === 'joined');
    assert.equal(cJoin1.seat, 2);
    assert.equal(cJoin1.host, false);

    b.drain();
    c.drain();
    // Host leaves the lobby.
    a.close();

    const bJoin2 = await b.next((m) => m.t === 'joined');
    assert.equal(bJoin2.seat, 0);
    assert.equal(bJoin2.host, true);

    const cJoin2 = await c.next((m) => m.t === 'joined');
    assert.equal(cJoin2.seat, 1);
    assert.equal(cJoin2.host, false);

    // New host B can start the game without error.
    b.send({ t: 'start', fillAI: false });
    const started = await b.state((m) => m.phase === 'await_roll');
    assert.equal(started.players.length, 2);
    assert.equal(started.players[0].name, 'GuestB');
    assert.equal(started.players[1].name, 'GuestC');
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test('stake cap, 1-player fillAI=false rejection, and leave message', async () => {
  const a = await connect();
  try {
    a.send({ t: 'create', name: 'Whale', stake: 1e308 });
    const joined = await a.next((m) => m.t === 'joined');
    const st = await a.state();
    assert.equal(st.stake, G.MAX_STAKE);

    // Reject 1-player match when fillAI: false.
    a.send({ t: 'start', fillAI: false });
    const err = await a.next((m) => m.t === 'error');
    assert.match(err.msg, /at least 2 players/i);

    // Leave cleans up the empty room.
    a.send({ t: 'leave' });
    const left = await a.next((m) => m.t === 'left');
    assert.equal(left.t, 'left');
    assert.equal(app.rooms.has(joined.code), false);
  } finally {
    a.close();
  }
});

test('chat sanitization, rate limit, and system message separation', async () => {
  const a = await connect();
  const b = await connect();
  try {
    a.send({ t: 'create', name: 'table' }); // attempt spoofing old system sender name
    const { code } = await a.next((m) => m.t === 'joined');
    b.send({ t: 'join', code, name: 'Bob' });
    await b.next((m) => m.t === 'joined');

    // Empty / control-only chat is rejected.
    a.send({ t: 'chat', text: '   \n\r\t\x00   ' });
    const emptyErr = await a.next((m) => m.t === 'error');
    assert.match(emptyErr.msg, /empty/i);

    // Newlines and angle brackets are stripped from chat.
    a.send({ t: 'chat', text: 'hello\n\n<script>alert(1)</script>\tworld' });
    const chat = await b.next((m) => m.t === 'chat');
    assert.equal(chat.from, 'table');
    assert.equal(chat.text, 'hello scriptalert(1)/script world');
    assert.ok(!chat.text.includes('\n') && !chat.text.includes('<'));

    // Chat rate limit triggers after exceeding 5 chats in window.
    for (let i = 0; i < 4; i++) a.send({ t: 'chat', text: 'msg ' + i });
    a.send({ t: 'chat', text: 'too fast' });
    const rateErr = await a.next((m) => m.t === 'error');
    assert.match(rateErr.msg, /rate limit/i);

    // Capture emits a distinct { t: 'system' } event rather than { t: 'chat', from: 'table' }.
    a.send({ t: 'start', fillAI: false });
    await b.state((m) => m.phase === 'await_roll');
    const room = app.rooms.get(code);
    room.players[0].toks = [1, -1, -1, -1];
    room.players[1].toks = [37, -1, -1, -1];
    room.turn = 1;
    room.dice = 3;
    room.phase = 'await_move';
    b.send({ t: 'move', ti: 0 });
    const sys = await a.next((m) => m.t === 'system');
    assert.match(sys.text, /sent 1 token/i);
  } finally {
    a.close();
    b.close();
  }
});

test('non-active human disconnect during AI turn preserves single AI timer without overlap', async () => {
  const a = await connect();
  const b = await connect();
  try {
    a.send({ t: 'create', name: 'A' });
    const { code } = await a.next((m) => m.t === 'joined');
    b.send({ t: 'join', code, name: 'B' });
    await b.next((m) => m.t === 'joined');

    a.send({ t: 'start', fillAI: true });
    await a.state((m) => m.phase === 'await_roll');
    a.drain();

    const room = app.rooms.get(code);
    const origRoll = G.rollDice;
    G.rollDice = () => 3;
    try {
      a.send({ t: 'roll' });
      await a.state((m) => m.phase === 'resolving');
      const timerBefore = room._timer;
      assert.ok(timerBefore, 'resolving timer is active');

      // Non-active human B disconnects during resolving timer.
      b.close();
      await a.state((m) => m.players[1] && m.players[1].ai === true);
      assert.equal(room._timer, timerBefore, 'non-active disconnect must not overwrite or duplicate active timer');
    } finally {
      G.rollDice = origRoll;
    }
  } finally {
    a.close();
    b.close();
  }
});

test('per-IP room cap rejects creating rooms past MAX_ROOMS_PER_IP', async () => {
  const sockets = [];
  try {
    for (let i = 0; i < 10; i++) {
      const s = await connect();
      sockets.push(s);
      s.send({ t: 'create', name: 'R' + i });
      await s.next((m) => m.t === 'joined');
    }
    const extra = await connect();
    sockets.push(extra);
    extra.send({ t: 'create', name: 'TooMany' });
    const err = await extra.next((m) => m.t === 'error');
    assert.match(err.msg, /too many active rooms/i);
  } finally {
    sockets.forEach((s) => s.close());
    // Wait briefly so close handlers clean up the 10 rooms before subsequent tests.
    await new Promise((r) => setTimeout(r, 150));
  }
});

test('WebSocket rejects foreign Origin headers by default', async () => {
  const ws = new WebSocket(wsUrl(), { headers: { origin: 'https://evil.example' } });
  const [err] = await once(ws, 'error');
  assert.match(String(err.message), /403/);
});

test('create -> join -> start -> a full game reaches a winner', async () => {
  const host = await connect();
  host.send({ t: 'create', name: '<b>Host</b>', stake: 10 });
  const joined = await host.next((m) => m.t === 'joined');
  assert.equal(joined.seat, 0);
  assert.equal(joined.host, true);
  assert.match(joined.code, /^[A-HJ-NP-Z2-9]{4}$/);

  const lobby = await host.state();
  assert.equal(lobby.phase, 'lobby');
  assert.equal(lobby.stake, 10);
  assert.equal(lobby.players[0].name, 'bHost/b', 'angle brackets are stripped');

  const guests = [];
  for (let i = 0; i < 3; i++) {
    const g = await connect();
    guests.push(g);
    g.send({ t: 'join', code: joined.code.toLowerCase(), name: 'G' + i });
    const ok = await g.next((m) => m.t === 'joined');
    assert.equal(ok.seat, i + 1);
    assert.equal(ok.host, false);
  }

  // A fifth player is rejected.
  const extra = await connect();
  extra.send({ t: 'join', code: joined.code, name: 'late' });
  const err = await extra.next((m) => m.t === 'error');
  assert.match(err.msg, /full/i);
  extra.close();

  // Only the host may start.
  guests[0].send({ t: 'start' });
  const notHost = await guests[0].next((m) => m.t === 'error');
  assert.match(notHost.msg, /host/i);

  host.send({ t: 'start', fillAI: false });
  let st = await host.state((m) => m.phase === 'await_roll');
  assert.equal(st.players.length, 4);
  assert.equal(st.pot, 40);
  assert.equal(st.turn, 0);

  // Play the whole game: whoever is on turn rolls, then moves if allowed.
  const clients = [host, ...guests];
  let over = null;
  for (let guard = 0; guard < 5000 && !over; guard++) {
    const current = st.turn;
    const client = clients[current];
    client.drain();
    if (st.phase === 'await_roll') {
      client.send({ t: 'roll' });
    } else if (st.phase === 'await_move') {
      const player = st.players[current];
      const legal = player.toks
        .map((prog, i) => ({ prog, i }))
        .filter(({ prog }) => G.canMove({}, prog, st.dice))
        .map(({ i }) => i);
      assert.ok(legal.length > 0, 'phase await_move must have at least one legal token');
      client.send({ t: 'move', ti: legal[0] });
    } else {
      break;
    }
    st = await waitAdvance(host, st);
    if (st.phase === 'over') over = st;
  }

  assert.ok(over, 'the game finished');
  assert.ok(over.winner >= 0, 'there is a winner');
  assert.equal(over.players[over.winner].toks.every((t) => t >= 56), true);

  clients.forEach((c) => c.close());
});

test('malformed input is rejected without killing the connection', async () => {
  const client = await connect();
  client.send({ t: 'join', code: 'ZZZZ' });
  assert.match((await client.next((m) => m.t === 'error')).msg, /not found/i);

  client.ws.send('not json');
  assert.match((await client.next((m) => m.t === 'error')).msg, /JSON/i);

  client.send({ t: 'nonsense' });
  assert.match((await client.next((m) => m.t === 'error')).msg, /not in a room/i);

  client.send({ t: 'ping' });
  assert.equal((await client.next((m) => m.t === 'pong')).t, 'pong');

  client.close();
});

test('a player leaving the lobby empties the room; leaving mid-game hands the seat to the AI', async () => {
  const a = await connect();
  a.send({ t: 'create', name: 'A' });
  const { code } = await a.next((m) => m.t === 'joined');

  const b = await connect();
  b.send({ t: 'join', code, name: 'B' });
  await b.next((m) => m.t === 'joined');

  b.close();
  const afterLeave = await a.state((m) => m.players.length === 1);
  assert.equal(afterLeave.players.length, 1, 'lobby seat is freed immediately');

  a.send({ t: 'start', fillAI: true });
  let st = await a.state((m) => m.phase === 'await_roll');
  assert.equal(st.players.length, 4, 'AI fills the empty seats');

  a.close();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(app.rooms.has(code), false, 'room with no humans left is deleted');
});
