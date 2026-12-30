// Rooms, turn clock and HTTP. Clients long-poll /api/state and only ever receive cards they may see.
// shortcut: rooms live in memory, so a restart cancels the hands being played (chips are safe in accounts.js).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { randomInt, randomUUID } from 'node:crypto';
import * as accounts from './accounts.js';
import { HttpError } from './accounts.js';
import { Game } from './poker.js';
import { TienLen } from './tienlen.js';

const PORT = process.env.PORT || 3000;
const GAMES = new Map([['poker', Game], ['tienlen', TienLen]]);
const MAX_ROOMS = 1000;
const TURN_MS = 30_000, AWAY_TURN_MS = 1500, POLL_MS = 25_000, GONE_MS = 10 * 60_000;

const rooms = new Map();
// user id -> { room, p }. One table per account, held until the hand is over, so chips cannot be in two pots.
const seated = new Map();

// ---- rooms ----

function createRoom(kind) {
  const Rules = GAMES.get(kind);
  if (!Rules) throw new HttpError(400, 'Chọn game để mở bàn');
  if (rooms.size >= MAX_ROOMS) throw new HttpError(503, 'Đang có quá nhiều bàn, thử lại sau');
  let code;
  do code = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(32)]).join('');
  while (rooms.has(code));
  const room = { code, kind, game: new Rules(), members: new Map(), waiters: new Set(), version: 1, seq: 0, running: false, timer: null, deadline: 0 };
  rooms.set(code, room);
  return room;
}

function join(room, user) {
  const at = seated.get(user.id);
  if (at?.p.left) throw new HttpError(409, 'Ván bạn vừa rời chưa xong, chờ một lát rồi vào lại');
  if (at?.room === room) return;
  if (at) throw new HttpError(409, `Bạn đang ngồi ở bàn ${at.room.code}`);
  const taken = room.game.players.map(p => p.seat);
  const { seats } = room.game.constructor;
  const seat = Array.from({ length: seats }, (_, i) => i).find(i => !taken.includes(i));
  if (seat === undefined) throw new HttpError(409, `Bàn đã đủ ${seats} người`);
  const p = { id: randomUUID(), user: user.id, seat, name: user.name, stack: user.chips, adjust: 0, sitOut: false, gone: false, lastSeen: Date.now() };
  room.game.add(p);
  room.members.set(user.id, p);
  seated.set(user.id, { room, p });
  sync(room);
}

function leave(room, userId) {
  const p = room.members.get(userId), g = room.game;
  room.members.delete(userId);
  g.remove(p);
  if (!g.players.includes(p)) seated.delete(userId);
  if (room.members.size) return sync(room);
  // Everyone left: play out an all-in so the chips still go to the right accounts.
  while (g.phase === 'runout') g.runoutStep();
  if (g.phase === 'done') bankHand(room);
  clearTimeout(room.timer);
  rooms.delete(room.code);
}

// Accounts only change when a hand ends, so a crash mid-hand gives every bet back.
function bankHand(room) {
  for (const p of room.game.players) {
    p.stack = Math.max(0, p.stack + p.adjust);
    p.adjust = 0;
    if (p.left) seated.delete(p.user);
  }
  accounts.bank(room.game.players.map(p => [p.user, p.stack]));
}

function adminSetChips({ id, chips }) {
  const before = accounts.allUsers().find(u => u.id === id)?.chips;
  accounts.setChips(id, chips);
  const at = seated.get(id);
  if (!at) return;
  // During a hand some chips are in the pot, so the change waits until the hand is paid out.
  if (['playing', 'runout'].includes(at.room.game.phase)) at.p.adjust += chips - before;
  else at.p.stack = chips;
  sync(at.room);
}

// lastSeen covers proxies that never tell us the browser closed the connection.
const online = p => !p.gone && Date.now() - p.lastSeen < POLL_MS + 15_000;
const ready = room => room.game.players.filter(p => !p.left && !p.sitOut && p.stack > 0 && online(p));

function nextHand(room) {
  const g = room.game;
  g.players = g.players.filter(p => !p.left);
  const dealtIn = ready(room);
  room.running = dealtIn.length >= 2;
  if (room.running) g.start(dealtIn);
  else g.phase = 'idle';
  sync(room);
}

function timeUp(room) {
  const g = room.game;
  if (g.phase === 'playing') {
    g.turn.sitOut = true;
    g.timeOut();
  } else if (g.phase === 'runout') g.runoutStep();
  else return nextHand(room);
  sync(room);
}

// Call after any change: restarts the clock if the game moved on, then answers every waiting browser.
function sync(room) {
  const g = room.game;
  if (room.seq !== g.seq) {
    room.seq = g.seq;
    if (g.phase === 'done') bankHand(room);
    clearTimeout(room.timer);
    const ms = { playing: g.turn?.sitOut ? AWAY_TURN_MS : TURN_MS, runout: 1300, done: g.restMs }[g.phase];
    room.deadline = Date.now() + ms;
    room.timer = setTimeout(timeUp, ms, room);
  }
  room.version++;
  for (const w of room.waiters) w.answer();
}

function view(room, me, req) {
  const g = room.game;
  return {
    v: room.version, code: room.code, kind: room.kind, you: me.id, share: shareOrigin(req),
    phase: g.phase, turn: g.turn?.id ?? null, msLeft: Math.max(0, room.deadline - Date.now()), turnMs: TURN_MS,
    canStart: !room.running && ready(room).length >= 2, ...g.view(me),
    players: g.players.map(p => ({
      id: p.id, seat: p.seat, name: p.name, stack: p.stack, last: p.last, won: p.won, sitOut: p.sitOut, online: online(p),
      ...g.viewPlayer(p, me),
    })),
  };
}

setInterval(() => {
  for (const room of rooms.values())
    for (const [userId, p] of room.members)
      if (!online(p) && Date.now() - p.lastSeen > GONE_MS) leave(room, userId);
}, 60_000).unref();

// ---- http ----

const homeNet = ip => /^(192\.168|10)\./.test(ip); // home routers come before VPN and WSL adapters
const lanIps = () => Object.values(networkInterfaces()).flat()
  .filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address)
  .sort((a, b) => homeNet(b) - homeNet(a));

// Friends cannot open a localhost link, so the host's invite uses the LAN address instead.
function shareOrigin(req) {
  const ip = /^(localhost|127\.0\.0\.1)(:|$)/.test(req.headers.host) && lanIps()[0];
  return ip ? `http://${ip}:${PORT}` : null;
}

async function readJson(req) {
  // Browsers cannot send this content type cross-site without permission, which blocks forged requests.
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Cần gửi JSON');
  let body = '';
  for await (const chunk of req) if ((body += chunk).length > 2000) throw new HttpError(413, 'Dữ liệu quá lớn');
  try { return Object(JSON.parse(body)); } catch { throw new HttpError(400, 'JSON không hợp lệ'); }
}

const token = req => /(?:^|;\s*)poker_sid=([\da-f]{64})/.exec(req.headers.cookie)?.[1];

function setToken(req, res, value) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('set-cookie', `poker_sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${value ? accounts.SESSION_DAYS * 86_400 : 0}${secure}`);
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function findRoom(code) {
  const room = rooms.get(String(code ?? '').trim().toUpperCase());
  if (!room) throw new HttpError(404, 'Không tìm thấy bàn này');
  return room;
}

function act(room, userId, { type, amount, cards }) {
  const me = room.members.get(userId), g = room.game;
  if (!me) throw new HttpError(403, 'Bạn chưa vào bàn này');
  if (type === 'leave') return leave(room, userId);
  if (type === 'start') {
    if (room.running) return;
    if (ready(room).length < 2) throw new HttpError(400, 'Cần ít nhất 2 người để chia bài');
    return nextHand(room);
  }
  if (type === 'back') {
    if (me.sitOut && g.turn === me) room.seq = -1; // give back a full turn clock
    me.sitOut = false;
  }
  else {
    try { g.act(me, type, room.kind === 'tienlen' ? cards : amount); } catch (e) { throw new HttpError(400, e.message); }
  }
  sync(room);
}

function poll(room, userId, v, req, res) {
  const me = room.members.get(userId);
  if (!me) throw new HttpError(403, 'Bạn chưa vào bàn này');
  me.lastSeen = Date.now();
  if (me.gone) { me.gone = false; sync(room); }
  if (v !== room.version) return send(res, 200, view(room, me, req));

  const waiter = {
    me,
    answer() {
      clearTimeout(timer);
      room.waiters.delete(waiter);
      if (room.members.get(userId) === me) send(res, 200, view(room, me, req));
      else send(res, 403, { error: 'Bạn đã rời bàn' });
    },
  };
  const timer = setTimeout(waiter.answer, POLL_MS);
  room.waiters.add(waiter);
  res.on('close', () => {
    if (!room.waiters.delete(waiter)) return; // already answered
    clearTimeout(timer);
    if ([...room.waiters].some(w => w.me === me)) return; // still open in another tab
    me.gone = true;
    sync(room);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(await readFile(new URL('./index.html', import.meta.url)));
    }

    if (route === 'POST /api/register' || route === 'POST /api/login') {
      const body = await readJson(req);
      setToken(req, res, await (route === 'POST /api/login' ? accounts.login(body, req.socket.remoteAddress) : accounts.register(body)));
      return send(res, 200, {});
    }
    const user = accounts.userOf(token(req));
    if (!user) throw new HttpError(401, 'Bạn cần đăng nhập');
    const query = url.searchParams;
    if (route === 'GET /api/me') {
      const at = seated.get(user.id);
      return send(res, 200, { name: user.name, chips: user.chips, admin: !!user.admin, room: at && !at.p.left ? at.room.code : null });
    }
    if (route === 'GET /api/state') return poll(findRoom(query.get('room')), user.id, Number(query.get('v')), req, res);
    if (url.pathname.startsWith('/api/admin/') && !user.admin) throw new HttpError(403, 'Chỉ admin mới làm được việc này');
    if (route === 'GET /api/admin/users')
      return send(res, 200, { users: accounts.allUsers().map(u => ({ ...u, room: seated.get(u.id)?.room.code ?? null })) });

    const posts = {
      'POST /api/logout': () => { accounts.logout(token(req)); setToken(req, res, ''); },
      'POST /api/admin/chips': body => adminSetChips(body),
      'POST /api/act': body => act(findRoom(body.room), user.id, body),
      'POST /api/join': body => { const room = findRoom(body.room); join(room, user); return { room: room.code }; },
      'POST /api/create': body => {
        const room = createRoom(body.game);
        try { join(room, user); } catch (e) { rooms.delete(room.code); throw e; }
        return { room: room.code };
      },
    };
    if (!Object.hasOwn(posts, route)) throw new HttpError(404, 'Không có trang này');
    send(res, 200, posts[route](await readJson(req)) ?? {});
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status ?? 500, { error: e.status ? e.message : 'Máy chủ gặp lỗi' });
  }
});

server.listen(PORT, () => {
  console.log(`Máy này:      http://localhost:${PORT}`);
  for (const ip of lanIps()) console.log(`Cùng Wi-Fi:   http://${ip}:${PORT}`);
});
