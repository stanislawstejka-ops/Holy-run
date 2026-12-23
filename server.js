// Guardian Mile: authoritative multiplayer server.
//   npm install && npm start      (keep game.html in the same folder)
// Env: PORT, ALLOWED_ORIGINS (comma separated), MAX_ROOMS, GRACE_MS
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const { WebSocketServer } = require("ws");
const loadSim = require("./sim");
const { predict, diff, apply } = require("./sync");

const PORT = +process.env.PORT || 3000;
const MAX_ROOMS = +process.env.MAX_ROOMS || 1000;
const GRACE_MS = +process.env.GRACE_MS || 30000; // time to reconnect before forfeit
const ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").filter(Boolean);
const TICK_MS = 1000 / 30, SEND_EVERY = 2, KEEPALIVE_MS = 500;
const sim = loadSim();

/* ---------- HTTP: the unchanged game plus the network adapter ---------- */
const read = f => fs.readFileSync(path.join(__dirname, f), "utf8");
const PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>body{margin:0}[hidden]{display:none!important}*{box-sizing:border-box}</style></head><body>' +
  read("game.html") + '<script src="/sync.js"></script><script src="/net-client.js"></script></body></html>';
const FILES = {
  "/": ["text/html", PAGE],
  "/sync.js": ["text/javascript", read("sync.js")],
  "/net-client.js": ["text/javascript", read("net-client.js")]
};

const rooms = new Map();
const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/healthz") return res.writeHead(200).end(JSON.stringify({ ok: true, rooms: rooms.size }));
  if (!Object.hasOwn(FILES, url)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": FILES[url][0] + "; charset=utf-8" }).end(FILES[url][1]);
});

/* ---------- rooms ---------- */
const other = r => (r === "angel" ? "devil" : "angel");
const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

function newCode() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  let c;
  do c = Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join("");
  while (rooms.has(c));
  return c;
}

function seat(room, role, ws) {
  const p = room.players[role] = { role, ws, token: crypto.randomBytes(12).toString("hex"), seq: 0, sent: null, sentAt: 0, goneAt: 0 };
  ws.room = room; ws.player = p;
  send(ws, { t: "joined", code: room.code, role, token: p.token, waiting: !room.players[other(role)] });
}

const present = (room, role) => !!room.players[role]?.ws;
const running = room => !!room.S && present(room, "angel") && present(room, "devil");

function startMatch(room) {
  room.S = sim.newGame(true);
  room.acc = 0;
  for (const p of Object.values(room.players)) p.sent = null;
  broadcast(room, true);
}

function closeRoom(room) {
  rooms.delete(room.code);
  for (const p of Object.values(room.players)) if (p.ws) { p.ws.room = p.ws.player = null; }
}

// remaining player wins; the room is then closed
function forfeit(room, loser) {
  const winner = room.players[other(loser)];
  if (room.S && winner?.ws) {
    if (!room.S.over) sim.end(room.S, other(loser), "Your opponent left the game.");
    send(winner.ws, { t: "peer", on: true });
    update(room, winner, Date.now());
  }
  closeRoom(room);
}

/* ---------- state sync ---------- */
// each role only receives what its screen uses (hidden hands stay hidden)
function viewFor(snap, role) {
  const v = { ...snap };
  if (role === "angel") { delete v.hand; delete v.a; }   // own pointer is drawn locally
  else { delete v.tg; delete v.dp; }
  delete v.versus; v.versus = true;
  return JSON.parse(JSON.stringify(v));                  // detach from live simulation objects
}

function update(room, p, now, snap = sim.snapshot(room.S)) {
  if (!p.ws || p.ws.readyState !== 1) return;
  const next = viewFor(snap, p.role);
  if (!p.sent) {
    p.sent = next; p.sentAt = now;
    return send(p.ws, { t: "s", full: next, seq: p.seq });
  }
  if (p.ws.bufferedAmount > 16384) return;               // slow link: skip, the next delta covers it
  const el = now - p.sentAt;
  const base = predict(p.sent, el / 1000);
  const d = diff(base, next);
  if (!d && (el < KEEPALIVE_MS || next.over)) return;    // nothing new: send nothing
  p.sent = apply(base, d); p.sentAt = now;
  send(p.ws, { t: "s", el, d: d || undefined });
}

function broadcast(room, full) {
  const snap = sim.snapshot(room.S), now = Date.now();
  for (const p of Object.values(room.players)) {
    if (full) p.sent = null;
    update(room, p, now, snap);
  }
}

/* ---------- messages (all input is untrusted) ---------- */
const num = (v, max) => (Number.isFinite(v) ? Math.round(Math.min(max, Math.max(0, v))) : null);

function cleanCommand(c) {
  if (!c || typeof c !== "object") return null;
  if (c.t === "card" && Number.isInteger(c.id) && typeof c.c === "string") return { t: "card", id: c.id, c: c.c };
  if (c.t === "place" && [0, 1, 2, 3].includes(c.slot) && typeof c.k === "string" && Number.isFinite(c.x)) return { t: "place", slot: c.slot, k: c.k, x: c.x };
  return null; // jump and shield are solo-only
}

const handlers = {
  create(ws, m) {
    if (ws.room) return;
    if (rooms.size >= MAX_ROOMS) return send(ws, { t: "err", m: "The server is full. Try again soon." });
    const room = { code: newCode(), players: {}, S: null, acc: 0, born: Date.now() };
    rooms.set(room.code, room);
    seat(room, m.role === "devil" ? "devil" : "angel", ws);
  },
  join(ws, m) {
    if (ws.room) return;
    const room = rooms.get(String(m.code).toUpperCase());
    if (!room) return send(ws, { t: "err", m: "No game with that code." });
    const free = ["angel", "devil"].find(r => !room.players[r]);
    if (!free) return send(ws, { t: "err", m: "That game already has two players." });
    if (!present(room, other(free))) return send(ws, { t: "err", m: "The host is offline. Try again in a moment." });
    seat(room, free, ws);
    for (const p of Object.values(room.players)) send(p.ws, { t: "peer", on: true });
    startMatch(room);
  },
  resume(ws, m) {
    if (ws.room) return;
    const room = rooms.get(String(m.code).toUpperCase());
    const p = room && Object.values(room.players).find(q => q.token === m.token);
    if (!p) return handlers.join(ws, m);
    if (p.ws) { const old = p.ws; old.room = old.player = null; old.close(4000, "replaced"); }
    p.ws = ws; p.goneAt = 0; p.sent = null; ws.room = room; ws.player = p;
    send(ws, { t: "joined", code: room.code, role: p.role, token: p.token, waiting: !room.S });
    if (!room.S) return;
    const peerOn = present(room, other(p.role));
    send(ws, { t: "peer", on: peerOn });
    if (peerOn) send(room.players[other(p.role)].ws, { t: "peer", on: true });
    broadcast(room, true);
  },
  ptr(ws, m) {
    const room = ws.room, x = num(m.x, 960), y = num(m.y, 540);
    if (!room?.S || x === null || y === null || !running(room)) return;
    if (ws.player.role === "devil") { room.S.dp = { x, y }; return; }
    const downChanged = room.S.a.down !== !!m.d;
    room.S.a = { x, y, down: !!m.d };
    if (downChanged) sim.step(room.S, 0.001); // so a quick tap between ticks is not lost
  },
  cmd(ws, m) {
    const room = ws.room, p = ws.player;
    if (!room?.S || !running(room)) return;
    if (!Number.isSafeInteger(m.n) || m.n <= p.seq) return; // duplicate or replayed
    p.seq = m.n;
    const c = cleanCommand(m.c);
    if (!c) return;
    sim.command(room.S, c, p.role); // the game's rules check role, cooldown, card and position
    broadcast(room);
  },
  again(ws, m) {
    const room = ws.room;
    if (room?.S?.over && m.id === room.S.id && running(room)) startMatch(room);
  },
  leave(ws) {
    const room = ws.room;
    if (!room) return;
    const role = ws.player.role;
    ws.room = ws.player = null;
    room.players[role].ws = null;
    forfeit(room, role);
  }
};

const wss = new WebSocketServer({
  server,
  maxPayload: 512,
  perMessageDeflate: false, // messages are tiny; compression costs more than it saves
  verifyClient: ({ origin }) => !ORIGINS.length || ORIGINS.includes(origin)
});

wss.on("connection", ws => {
  ws.alive = true;
  ws.budget = 120;
  ws.on("pong", () => (ws.alive = true));
  ws.on("error", () => {});
  ws.on("message", data => {
    if (--ws.budget < 0) return ws.close(1008, "too many messages");
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m && typeof m.t === "string" && Object.hasOwn(handlers, m.t)) handlers[m.t](ws, m);
  });
  ws.on("close", () => {
    const room = ws.room, p = ws.player;
    if (!room || !p || p.ws !== ws) return;
    p.ws = null;
    p.goneAt = Date.now();
    send(room.players[other(p.role)]?.ws, { t: "peer", on: false }); // match pauses
  });
});

/* ---------- loops ---------- */
let last = Date.now(), tick = 0;
const loop = setInterval(() => {
  const now = Date.now(), dt = Math.min(250, now - last);
  last = now; tick++;
  for (const room of rooms.values()) {
    const gone = Object.values(room.players).find(p => p.goneAt && now - p.goneAt > GRACE_MS);
    if (gone) { forfeit(room, gone.role); continue; }
    if (now - room.born > 3600000) { closeRoom(room); continue; } // abandoned rooms
    if (!running(room)) continue;
    try {
      room.acc += dt;
      while (room.acc >= TICK_MS) { sim.step(room.S, TICK_MS / 1000); room.acc -= TICK_MS; }
      if (room.S.over) room.born = Math.max(room.born, now - 3000000);
      if (tick % SEND_EVERY === 0) broadcast(room);
    } catch (e) {
      console.error("room " + room.code, e); // one bad room must not stop the others
      closeRoom(room);
    }
  }
}, TICK_MS);

const budget = setInterval(() => wss.clients.forEach(ws => (ws.budget = 120)), 1000);
const heartbeat = setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false;
  ws.ping();
}), 10000);

function shutdown() {
  [loop, budget, heartbeat].forEach(clearInterval);
  wss.clients.forEach(ws => ws.close(1001, "server restarting"));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
server.listen(PORT, () => console.log("Guardian Mile on port " + PORT));
