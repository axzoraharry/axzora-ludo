#!/usr/bin/env node
/**
 * Axzora online Ludo — authoritative room server.
 *
 * Original code (MIT). The server owns the game state and the rules, so no
 * client can cheat: it seats players into rooms (create / join by 4-letter
 * code), rolls the dice, validates every move, resolves captures, and syncs
 * the full state to everyone in real time over WebSockets. Empty seats can be
 * filled by AI so a solo player can still start. Happy Paisa staking is carried
 * as room metadata (stake + pot) — settlement is confirmed by the app's wallet.
 *
 * The rules themselves live in game.js so they can be tested without sockets.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const G = require('./game');

const PORT = process.env.PORT === undefined || process.env.PORT === '' ? 8080 : Number(process.env.PORT);
const HOST = process.env.HOST || '0.0.0.0';
const VERSION = require('./package.json').version;

// ---- limits ---------------------------------------------------------------
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 500;
const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 2000;
const MAX_CONN_PER_IP = Number(process.env.MAX_CONN_PER_IP) || 20;
const MAX_ROOMS_PER_IP = Number(process.env.MAX_ROOMS_PER_IP) || 10;
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 5000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 200;
const CHAT_RATE_MAX = Number(process.env.CHAT_RATE_MAX) || 5;
const MAX_PAYLOAD = 2048;                  // bytes per client message
const MAX_NAME = 16;
const MAX_CHAT = 140;
const LOBBY_IDLE_MS = 15 * 60 * 1000;      // empty/lobby rooms are dropped after 15 min
const OVER_IDLE_MS = 3 * 60 * 1000;        // finished games are reaped after 3 min
const GAME_IDLE_MS = 60 * 60 * 1000;       // abandoned games after 1 h
const SWEEP_MS = 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
const NO_MOVE_MS = 700;
const AI_ROLL_MS = 600;
const AI_MOVE_MS = 550;

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? new Set(process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean))
  : null;

const rooms = new Map();                   // code -> room
const ipConnections = new Map();           // ip -> active socket count
let connectionCount = 0;

// ---- helpers --------------------------------------------------------------
const send = (ws, obj) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (e) {} };
const fail = (ws, msg) => send(ws, { t: 'error', msg });

function broadcast(room) {
  const msg = JSON.stringify(G.view(room));
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === 1) { try { p.ws.send(msg); } catch (e) {} }
  }
}

function broadcastChat(room, from, text) {
  const msg = JSON.stringify({ t: 'chat', from, text });
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === 1) { try { p.ws.send(msg); } catch (e) {} }
  }
}

function broadcastSystem(room, text) {
  const msg = JSON.stringify({ t: 'system', text });
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === 1) { try { p.ws.send(msg); } catch (e) {} }
  }
}

const sanitiseName = (name) => {
  const s = String(name == null ? 'Player' : name).replace(/[\u0000-\u001f\u007f<>&]/g, '').trim();
  return (s || 'Player').slice(0, MAX_NAME);
};

const sanitiseChat = (text) => {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CHAT);
};

function getClientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(bucket, max, windowMs) {
  const now = Date.now();
  while (bucket.length && now - bucket[0] >= windowMs) bucket.shift();
  if (bucket.length >= max) return false;
  bucket.push(now);
  return true;
}

function roomsForIp(ip) {
  let count = 0;
  for (const r of rooms.values()) {
    if (r._ownerIp === ip) count++;
  }
  return count;
}

// ---- single-timer & sequence guard per room -------------------------------
function clearRoomTimer(room) {
  if (room._timer) {
    clearTimeout(room._timer);
    room._timer = null;
  }
  room._seq = (room._seq || 0) + 1;
}

function setRoomTimer(room, delayMs, fn) {
  clearRoomTimer(room);
  const seq = room._seq;
  room._timer = setTimeout(() => {
    room._timer = null;
    if (rooms.get(room.code) !== room || room._seq !== seq) return;
    fn();
  }, delayMs);
}

// ---- turn engine ----------------------------------------------------------
function scheduleAI(room) {
  if (room._timer) return;
  const p = room.players[room.turn];
  if (!p || !p.ai) return;

  const seat = room.turn;
  if (room.phase === 'await_roll') {
    setRoomTimer(room, AI_ROLL_MS, () => doRoll(room, seat));
  } else if (room.phase === 'await_move') {
    setRoomTimer(room, AI_MOVE_MS, () => {
      if (room.phase !== 'await_move' || room.turn !== seat) return;
      const moves = G.movable(room, seat);
      if (moves.length > 0) {
        doMove(room, seat, G.aiPick(room, seat, moves));
      } else {
        G.nextTurn(room);
        broadcast(room);
        scheduleAI(room);
      }
    });
  }
}

function doRoll(room, seat) {
  if (room.phase !== 'await_roll' || room.turn !== seat) return false;
  clearRoomTimer(room);

  room.dice = G.rollDice();
  room.rolledSix = room.dice === 6;
  room.lastActivity = Date.now();

  const moves = G.movable(room, seat);
  if (moves.length === 0) {
    // Lock the phase immediately so double-rolls during the 700 ms reveal are impossible.
    room.phase = 'resolving';
    broadcast(room);
    setRoomTimer(room, NO_MOVE_MS, () => {
      if (room.phase !== 'resolving') return;
      G.nextTurn(room);
      broadcast(room);
      scheduleAI(room);
    });
    return true;
  }

  room.phase = 'await_move';
  broadcast(room);
  scheduleAI(room);
  return true;
}

function doMove(room, seat, tokenIndex) {
  if (room.phase !== 'await_move' || room.turn !== seat) return false;
  if (!G.movable(room, seat).includes(tokenIndex)) return false;

  clearRoomTimer(room);
  const result = G.applyMove(room, seat, tokenIndex);
  room.lastActivity = Date.now();

  if (G.checkWin(room, seat)) {
    broadcast(room);
    return true;
  }

  if (result.captured > 0) {
    broadcastSystem(room, room.players[seat].name + ' sent ' + result.captured + ' token(s) home');
  }

  if (room.rolledSix) {
    // Rolling a six earns another roll instead of passing the turn on.
    room.phase = 'await_roll';
    room.dice = 0;
    broadcast(room);
    scheduleAI(room);
  } else {
    G.nextTurn(room);
    broadcast(room);
    scheduleAI(room);
  }
  return true;
}

// ---- room lifecycle -------------------------------------------------------
function createRoom(ws, msg) {
  if (rooms.size >= MAX_ROOMS) return fail(ws, 'Server is at capacity, try again shortly');
  if (roomsForIp(ws._ip) >= MAX_ROOMS_PER_IP) return fail(ws, 'Too many active rooms from your IP');

  const room = G.newRoom(msg.stake);
  room.code = G.makeCode((c) => rooms.has(c));
  room._ownerIp = ws._ip;
  room._timer = null;
  room._seq = 0;
  room.players.push({ ws, seat: 0, color: G.COLORS[0], name: sanitiseName(msg.name), ai: false, toks: [-1, -1, -1, -1], done: false });
  rooms.set(room.code, room);
  ws._room = room.code;

  send(ws, { t: 'joined', code: room.code, seat: 0, host: true });
  broadcast(room);
}

function joinRoom(ws, msg) {
  const code = String(msg.code || '').toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) return fail(ws, 'Room not found');
  if (room.phase !== 'lobby') return fail(ws, 'Game already started');
  if (room.players.filter((p) => !p.ai).length >= 4) return fail(ws, 'Room full');

  const seat = room.players.length;
  room.players.push({ ws, seat, color: G.COLORS[seat % 4], name: sanitiseName(msg.name), ai: false, toks: [-1, -1, -1, -1], done: false });
  room.lastActivity = Date.now();
  ws._room = room.code;

  send(ws, { t: 'joined', code: room.code, seat, host: seat === room.host });
  broadcast(room);
}

function detachFromRoom(ws) {
  const room = rooms.get(ws._room);
  ws._room = null;
  if (!room) return false;
  const seat = G.seatOf(room, ws);
  if (seat < 0) return false;

  const wasLobby = room.phase === 'lobby';
  if (wasLobby) {
    room.players.splice(seat, 1);
    // Re-seat and re-colour the survivors, and keep host pointing at a live seat.
    room.players.forEach((p, i) => { p.seat = i; p.color = G.COLORS[i]; });
    if (room.host === seat || room.host >= room.players.length) room.host = 0;
    else if (room.host > seat) room.host--;
  } else {
    // Hand the seat to the AI so the other players are not stuck.
    room.players[seat].ai = true;
    room.players[seat].ws = null;
  }
  room.lastActivity = Date.now();

  if (room.players.filter((p) => !p.ai).length === 0) {
    clearRoomTimer(room);
    rooms.delete(room.code);
  } else {
    if (wasLobby) {
      // Notify surviving lobby players of their updated seat & host assignments.
      for (const p of room.players) {
        if (p.ws) send(p.ws, { t: 'joined', code: room.code, seat: p.seat, host: p.seat === room.host });
      }
    }
    broadcast(room);
    scheduleAI(room);
  }
  return true;
}

function handleMessage(ws, buf) {
  if (buf.length > MAX_PAYLOAD) return fail(ws, 'Message too large');
  if (!checkRateLimit(ws._msgTimes, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS)) {
    return fail(ws, 'Rate limit exceeded, slow down');
  }

  let msg;
  try { msg = JSON.parse(buf.toString()); } catch (e) { return fail(ws, 'Malformed JSON'); }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return fail(ws, 'Malformed message');

  if (msg.t === 'ping') return send(ws, { t: 'pong', ts: Date.now() });

  if (msg.t === 'create') {
    if (ws._room) return fail(ws, 'Already in a room');
    return createRoom(ws, msg);
  }
  if (msg.t === 'join') {
    if (ws._room) return fail(ws, 'Already in a room');
    return joinRoom(ws, msg);
  }

  const room = rooms.get(ws._room);
  if (!room) return fail(ws, 'Not in a room');
  const seat = G.seatOf(room, ws);
  if (seat < 0) return fail(ws, 'Not seated in this room');

  switch (msg.t) {
    case 'start': {
      if (seat !== room.host) return fail(ws, 'Only the host can start');
      if (room.phase !== 'lobby') return fail(ws, 'Game already started');
      const fillAI = msg.fillAI !== false;
      if (!fillAI && room.players.length < 2) {
        return fail(ws, 'Need at least 2 players to start without AI');
      }
      clearRoomTimer(room);
      G.startGame(room, fillAI);
      if (!room.players.length) return;
      broadcast(room);
      scheduleAI(room);
      return;
    }

    case 'roll':
      if (!doRoll(room, seat)) return fail(ws, 'Cannot roll right now');
      return;

    case 'move': {
      const ti = Number(msg.ti);
      if (!Number.isInteger(ti) || ti < 0 || ti > 3) return fail(ws, 'Invalid token');
      if (!doMove(room, seat, ti)) return fail(ws, 'Illegal move');
      return;
    }

    case 'chat': {
      if (!checkRateLimit(ws._chatTimes, CHAT_RATE_MAX, RATE_LIMIT_WINDOW_MS)) {
        return fail(ws, 'Chat rate limit exceeded');
      }
      const clean = sanitiseChat(msg.text);
      if (!clean) return fail(ws, 'Empty chat message');
      return broadcastChat(room, room.players[seat].name, clean);
    }

    case 'leave':
      detachFromRoom(ws);
      return send(ws, { t: 'left' });

    default:
      return fail(ws, 'Unknown message type: ' + msg.t.slice(0, 24));
  }
}

function handleClose(ws) {
  detachFromRoom(ws);
}

// ---- http + websocket -----------------------------------------------------
const startedAt = Date.now();

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'content-type'
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'no-referrer'
};

// ---- static client --------------------------------------------------------
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    return res.end('Bad Request');
  }
  if (urlPath.includes('\0')) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    return res.end('Bad Request');
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, rel);
  // Reject anything that escapes public/ after resolution.
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    return res.end('Forbidden');
  }
  try {
    fs.readFile(target, (error, data) => {
      if (error) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        return res.end('Not found');
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-cache',
        ...SECURITY_HEADERS
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch (e) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('Bad Request');
  }
}

const server = http.createServer((req, res) => {
  const rawPath = (req.url || '/').split('?')[0];
  if (rawPath === '/health') {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...CORS_HEADERS, ...SECURITY_HEADERS });
      return res.end();
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...CORS_HEADERS,
        ...SECURITY_HEADERS
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(JSON.stringify({
        ok: true,
        version: VERSION,
        rooms: rooms.size,
        connections: connectionCount,
        uptime: Math.round((Date.now() - startedAt) / 1000)
      }));
    }
    res.writeHead(405, {
      'content-type': 'text/plain; charset=utf-8',
      allow: 'GET, HEAD, OPTIONS',
      ...CORS_HEADERS,
      ...SECURITY_HEADERS
    });
    return res.end('Method not allowed');
  }
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
  res.end('Method not allowed');
});

function verifyOrigin(info, done) {
  const origin = info.origin;
  if (!origin) return done(true); // CLI, Node, and native clients without Origin
  if (ALLOWED_ORIGINS) {
    return done(ALLOWED_ORIGINS.has('*') || ALLOWED_ORIGINS.has(origin), 403, 'Origin not allowed');
  }
  try {
    const parsed = new URL(origin);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === info.req.headers.host) {
      return done(true);
    }
  } catch (e) { /* invalid origin */ }
  return done(false, 403, 'Origin not allowed');
}

const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD, verifyClient: verifyOrigin });

wss.on('connection', (ws, req) => {
  const ip = getClientIp(req);
  const ipCount = ipConnections.get(ip) || 0;
  if (connectionCount >= MAX_CONNECTIONS || ipCount >= MAX_CONN_PER_IP) {
    try { ws.close(1013, 'Server busy'); } catch (e) {}
    return;
  }
  connectionCount++;
  ipConnections.set(ip, ipCount + 1);
  ws._ip = ip;
  ws._msgTimes = [];
  ws._chatTimes = [];
  ws.isAlive = true;

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (buf) => {
    try { handleMessage(ws, buf); } catch (error) {
      console.error('[axzora-ludo] handler error:', error && error.message);
      fail(ws, 'Internal error');
    }
  });
  ws.on('close', () => {
    connectionCount--;
    const cur = (ipConnections.get(ip) || 1) - 1;
    if (cur <= 0) ipConnections.delete(ip);
    else ipConnections.set(ip, cur);
    try { handleClose(ws); } catch (e) {}
  });
  ws.on('error', () => {});
});

// Drop sockets that stopped answering, so rooms do not fill with ghosts.
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, HEARTBEAT_MS);

// Reap abandoned and finished rooms.
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const humans = room.players.filter((p) => !p.ai && p.ws).length;
    const idle = now - room.lastActivity;
    const limit = room.phase === 'over'
      ? OVER_IDLE_MS
      : (room.phase === 'lobby' || humans === 0) ? LOBBY_IDLE_MS : GAME_IDLE_MS;
    if (idle > limit) {
      clearRoomTimer(room);
      for (const p of room.players) { if (p.ws) { try { p.ws.close(1001, 'Room expired'); } catch (e) {} } }
      rooms.delete(code);
    }
  }
}, SWEEP_MS);

wss.on('close', () => { clearInterval(heartbeat); clearInterval(sweeper); });

function stop(callback) {
  clearInterval(heartbeat);
  clearInterval(sweeper);
  for (const room of rooms.values()) clearRoomTimer(room);
  for (const ws of wss.clients) { try { ws.close(1001, 'Server shutting down'); } catch (e) {} }
  try { wss.close(); } catch (e) {}
  server.close(() => { if (callback) callback(); });
}

const shutdown = () => {
  stop(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => console.log('[axzora-ludo] v' + VERSION + ' listening on ' + HOST + ':' + PORT));

module.exports = { server, wss, rooms, stop };
