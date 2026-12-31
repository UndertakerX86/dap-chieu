// Accounts, rooms and the turn clock. Nothing stays in memory between requests: each one loads the room,
// catches up on any clock that ran out, applies the change and saves it only if nobody else saved first.
import { Buffer } from 'node:buffer'; // not a global on Supabase, unlike Node
import { createHash, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { BauCua, TaiXiu, XocDia } from './dice.js';
import { Game } from './poker.js';
import { TienLen } from './tienlen.js';

const GAMES = new Map([['poker', Game], ['tienlen', TienLen], ['taixiu', TaiXiu], ['xocdia', XocDia], ['baucua', BauCua]]);
const START_CHIPS = 10_000, MAX_CHIPS = 1_000_000_000, SESSION_DAYS = 30;
const TURN_MS = 30_000, AWAY_TURN_MS = 1500, ONLINE_MS = 40_000, GONE_MS = 10 * 60_000;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---- passwords and sessions ----

const derive = promisify(scrypt);
const sha = token => createHash('sha256').update(token).digest('hex'); // a leaked table holds no usable sessions
const tidy = name => String(name ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
const keyOf = name => name.normalize('NFKC').toLowerCase();

async function hash(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}
async function matches(password, stored) {
  const [salt, want] = stored.split(':').map(x => Buffer.from(x, 'hex'));
  return timingSafeEqual(await derive(password, salt, 32), want);
}

// ---- saving a game: players are shared objects (turn, winner, who played what), so references are kept ----

export function pack(root) {
  const list = [], at = new Map();
  const visit = v => {
    if (v === null || typeof v !== 'object') return v;
    if (!at.has(v)) {
      at.set(v, list.push(null) - 1);
      const copy = Array.isArray(v) ? [] : {};
      list[at.get(v)] = copy;
      for (const k of Object.keys(v)) copy[k] = visit(v[k]);
    }
    return { $: at.get(v) };
  };
  visit(root);
  return list;
}
export function unpack(list) {
  const made = list.map(x => Array.isArray(x) ? [] : {});
  list.forEach((x, i) => { for (const k of Object.keys(x)) made[i][k] = x[k]?.$ === undefined ? x[k] : made[x[k].$]; });
  return made[0];
}

// ---- rooms ----

const inHand = g => ['playing', 'runout', 'betting'].includes(g.phase);
const ready = room => room.game.players.filter(p => !p.left && !p.sitOut && p.stack > 0 && p.online);
const enough = room => ready(room).length >= room.game.constructor.min;

function newRoom(kind) {
  const Rules = GAMES.get(kind);
  if (!Rules) throw new HttpError(400, 'Chọn game để mở bàn');
  const code = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[randomInt(32)]).join('');
  return { code, kind, version: 0, deadline: null, game: new Rules(), members: {}, running: false, seq: 0, paused: null };
}

function openRoom({ room: row, seated }, now) {
  const { game, ...rest } = unpack(row.state);
  const room = { ...rest, code: row.code, kind: row.kind, version: row.version, deadline: row.deadline, game: Object.assign(new (GAMES.get(row.kind))(), game) };
  for (const p of room.game.players) {
    const account = seated[p.user];
    p.seen = account?.seen ?? 0;
    p.online = now - p.seen < ONLINE_MS;
    // Between hands the account is the truth, so an admin's change shows up here.
    if (account && !inHand(room.game)) p.stack = account.chips;
  }
  return room;
}

// While an admin holds the table, `paused` keeps the milliseconds left and there is no deadline.
function setClock(room, now, ms) {
  if (room.paused == null) room.deadline = now + ms;
  else room.paused = ms;
}

// Call after any change to the game: restarts the clock if it moved on, and pays out a finished hand.
function sync(room, now) {
  const g = room.game;
  room.dirty = true;
  if (room.seq === g.seq) return;
  room.seq = g.seq;
  setClock(room, now, { playing: g.turn?.sitOut ? AWAY_TURN_MS : TURN_MS, runout: 1300, betting: g.betMs, done: g.restMs }[g.phase]);
  if (g.phase !== 'done') return;
  // Only the difference is saved, so chips an admin gave during the hand are kept.
  for (const p of g.players) {
    if (p.bought != null) room.deltas.push({ id: p.user, delta: p.stack - p.bought });
    p.bought = null;
    if (p.left) room.release.push(p.user);
  }
}

function nextHand(room, now) {
  const g = room.game;
  g.players = g.players.filter(p => !p.left);
  const dealtIn = ready(room);
  room.running = enough(room);
  if (room.running) {
    for (const p of dealtIn) p.bought = p.stack;
    g.start(dealtIn);
  } else {
    g.phase = 'idle';
    room.deadline = null;
  }
  sync(room, now);
}

function leave(room, userId, now) {
  const g = room.game, p = room.members[userId];
  delete room.members[userId];
  g.remove(p);
  if (!g.players.includes(p)) room.release.push(p.user);
  sync(room, now);
  if (Object.keys(room.members).length) return;
  // Everyone left: play out an all-in so the chips still go to the right accounts.
  while (g.phase === 'runout') g.runoutStep();
  sync(room, now);
  room.release.push(...g.players.map(x => x.user));
  room.gone = true;
}

// There is no server ticking between requests, so whoever asks next plays out the time that has passed.
function catchUp(room, now) {
  const g = room.game;
  if (room.paused != null) return;
  for (const [id, p] of Object.entries(room.members)) if (!room.gone && now - p.seen > GONE_MS) leave(room, id, now);
  for (let n = 0; !room.gone && room.deadline && now >= room.deadline && n < 1000; n++) {
    const at = room.deadline;
    if (g.phase === 'playing') {
      g.turn.sitOut = true;
      g.timeOut();
      sync(room, at);
    } else if (g.phase === 'runout') {
      g.runoutStep();
      sync(room, at);
    } else if (g.phase === 'betting') {
      g.roll();
      sync(room, at);
    } else nextHand(room, now);
  }
}

function sitDown(room, user, now) {
  if (room.members[user.id]) return;
  if (user.room === room.code) throw new HttpError(409, 'Ván bạn vừa rời chưa xong, chờ một lát rồi vào lại');
  if (user.room) throw new HttpError(409, `Bạn đang ngồi ở bàn ${user.room}`);
  const { seats } = room.game.constructor, taken = room.game.players.map(p => p.seat);
  const seat = Array.from({ length: seats }, (_, i) => i).find(i => !taken.includes(i));
  if (seat === undefined) throw new HttpError(409, `Bàn đã đủ ${seats} người`);
  const p = { id: randomUUID(), user: user.id, seat, name: user.name, stack: user.chips, bought: null, sitOut: false, online: true, seen: now };
  room.game.add(p);
  room.members[user.id] = p;
  room.join = user.id;
  sync(room, now);
}

function act(room, user, { type, amount, cards, bets }, now) {
  const me = room.members[user.id], g = room.game;
  if (!me) throw new HttpError(403, 'Bạn chưa vào bàn này');
  if (type === 'leave') return leave(room, user.id, now);
  if (room.paused != null) throw new HttpError(409, 'Admin đang tạm dừng bàn này');
  if (type === 'start') {
    if (room.running) return;
    if (!enough(room)) throw new HttpError(400, `Cần ít nhất ${g.constructor.min} người có chip để bắt đầu`);
    return nextHand(room, now);
  }
  // Any move shows they are back. Left marked as away, they would get 1.5 seconds a turn and be played for.
  if (me.sitOut && g.turn === me) room.seq = -1; // give back a full turn clock
  me.sitOut = false;
  if (type !== 'back') {
    if (g.phase === 'betting') me.bought ??= me.stack; // sat down after the betting opened
    try { g.act(me, type, { tienlen: cards, poker: amount }[room.kind] ?? bets); } catch (e) { throw new HttpError(400, e.message); }
  }
  sync(room, now);
}

// What an admin may do to any table, seated there or not.
const controls = {
  pause(room, body, now) {
    if (room.paused != null) return;
    room.paused = room.deadline ? Math.max(1, room.deadline - now) : 0;
    room.deadline = null;
  },
  resume(room, body, now) {
    if (room.paused == null) return;
    room.deadline = room.paused ? now + room.paused : null;
    room.paused = null;
  },
  kick(room, { id }, now) {
    if (!Object.hasOwn(room.members, id)) throw new HttpError(404, 'Người này không còn ở bàn');
    leave(room, id, now);
  },
  // An unfinished hand is called off: nothing was banked yet, so everyone keeps the chips they came with.
  close(room) {
    room.release.push(...room.game.players.map(p => p.user));
    room.gone = true;
  },
};

// The admin's overview. No cards: the admin plays too.
function overview(room, user, now) {
  const g = room.game;
  return {
    code: room.code, kind: room.kind, seats: g.constructor.seats, phase: g.phase, paused: room.paused != null,
    msLeft: room.deadline ? Math.max(0, room.deadline - now) : null, turnMs: g.phase === 'betting' ? g.betMs : TURN_MS, turn: g.turn?.user ?? null, pot: g.pot ?? null,
    players: g.players.map(p => ({
      id: p.user, name: p.name, seat: p.seat, stack: p.stack, change: p.bought == null ? null : p.stack - p.bought,
      online: p.online, sitOut: p.sitOut, left: !!p.left, last: p.last,
    })),
  };
}

function view(room, user, now) {
  const g = room.game, me = room.members[user.id];
  if (!me) return {};
  return {
    v: room.version, code: room.code, kind: room.kind, you: me.id,
    phase: g.phase, turn: g.turn?.id ?? null, msLeft: room.deadline ? Math.max(0, room.deadline - now) : null, turnMs: g.phase === 'betting' ? g.betMs : TURN_MS, paused: room.paused != null,
    canStart: !room.running && room.paused == null && enough(room), ...g.view(me),
    players: g.players.map(p => ({
      id: p.id, seat: p.seat, name: p.name, stack: p.stack, last: p.last, won: p.won, sitOut: p.sitOut, online: p.online,
      ...g.viewPlayer(p, me),
    })),
  };
}

// ---- requests ----

export function makeGame(db, clock = Date.now) {
  const nobody = hash(randomBytes(16).toString('hex')); // unknown names take as long to reject as wrong passwords

  async function load(token, code) {
    const found = typeof token === 'string' && token && await db('tc_load', { p_token: sha(token), p_code: code });
    if (!found) throw new HttpError(401, 'Bạn cần đăng nhập');
    return found;
  }

  async function save(room) {
    const { game, members, running, seq, paused } = room;
    try {
      return await db('tc_commit', {
        p_code: room.code, p_kind: room.kind, p_version: room.version, p_state: pack({ game: { ...game }, members, running, seq, paused }),
        p_deadline: room.deadline, p_deltas: room.deltas, p_join: room.join ?? null, p_release: room.release, p_delete: !!room.gone,
      });
    } catch (e) {
      if (/tc_seated/.test(e.message)) throw new HttpError(409, 'Bạn đang ngồi ở bàn khác');
      throw e;
    }
  }

  async function change(token, code, apply, look = view) {
    for (let n = 0; n < 8; n++) {
      const found = await load(token, code), now = clock();
      if (!found.room) throw new HttpError(404, 'Bàn này không có hoặc đã đóng');
      const room = Object.assign(openRoom(found, now), { deltas: [], release: [] });
      catchUp(room, now);
      if (room.gone) { await save(room); throw new HttpError(404, 'Bàn này đã đóng'); }
      apply(room, found.user, now);
      if (room.dirty) {
        if (await save(room) !== 'ok') continue; // someone else moved first: look again
        room.version++;
      }
      return look(room, found.user, now);
    }
    throw new HttpError(503, 'Bàn đang bận, thử lại');
  }

  async function openSession(id) {
    const token = randomBytes(32).toString('hex');
    await db('tc_open', { p_user: id, p_token: sha(token), p_days: SESSION_DAYS });
    return { token };
  }

  // A hand they left may only be waiting for its clock, so let it finish before asking who sits where.
  async function freed(token) {
    const { user } = await load(token, null);
    const table = user.room && await change(token, user.room, () => {}).catch(() => null);
    const after = (await load(token, null)).user;
    if (after.room && table && !table.you) throw new HttpError(409, 'Ván bạn vừa rời chưa xong, chờ một lát rồi thử lại');
    return after;
  }

  const roomCode = body => String(body.room ?? '').trim().toUpperCase();
  async function admin(token) {
    const { user } = await load(token, null);
    if (!user.admin) throw new HttpError(403, 'Chỉ admin mới làm được việc này');
  }

  const actions = {
    async register({ name, password }, address) {
      name = tidy(name);
      if (!/^[\p{L}\p{M}\p{N}_ ]{2,16}$/u.test(name)) throw new HttpError(400, 'Tên dài 2 đến 16 ký tự, chỉ gồm chữ, số, dấu cách và _');
      if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw new HttpError(400, 'Mật khẩu cần ít nhất 8 ký tự');
      if (!await db('tc_attempt', { p_slot: `new ${sha(address)}`, p_max: 20, p_seconds: 3600 })) throw new HttpError(429, 'Tạo quá nhiều tài khoản, thử lại sau 1 giờ');
      const id = await db('tc_register', { p_name: name, p_key: keyOf(name), p_password: await hash(password), p_chips: START_CHIPS });
      if (!id) throw new HttpError(409, 'Tên này đã có người dùng');
      return openSession(id);
    },
    async login({ name, password }, address) {
      const key = keyOf(tidy(name)), slot = `in ${sha(`${address} ${key}`)}`;
      // Counted before the slow check, so parallel guesses cannot slip past the limit.
      if (!await db('tc_attempt', { p_slot: slot, p_max: 5, p_seconds: 60 })) throw new HttpError(429, 'Sai quá nhiều lần, chờ 1 phút rồi thử lại');
      const user = await db('tc_find', { p_key: key });
      const ok = await matches(String(password ?? '').slice(0, 200), user?.password ?? await nobody);
      if (!user || !ok) throw new HttpError(401, 'Sai tên hoặc mật khẩu');
      await db('tc_clear', { p_slot: slot });
      return openSession(user.id);
    },
    async logout({ token }) { await db('tc_logout', { p_token: sha(String(token)) }); return {}; },
    async me({ token }) {
      const { user, room } = await load(token, null);
      const seated = room && unpack(room.state).members[user.id];
      return { name: user.name, chips: user.chips, admin: user.admin, room: seated ? room.code : null };
    },
    async create({ token, game }) {
      const user = await freed(token);
      for (let n = 0; n < 5; n++) {
        const room = Object.assign(newRoom(game), { deltas: [], release: [] });
        sitDown(room, user, clock());
        if (await save(room) === 'ok') return { room: room.code };
      }
      throw new HttpError(503, 'Chưa mở được bàn, thử lại');
    },
    async join(body) {
      const sit = () => change(body.token, roomCode(body), sitDown);
      return sit().catch(async e => {
        if (e.status !== 409) throw e;
        await freed(body.token); // the hand they left elsewhere may be over by now
        return sit();
      });
    },
    state: body => change(body.token, roomCode(body), (room, user) => {
      if (!room.members[user.id]) throw new HttpError(403, 'Bạn đã rời bàn');
    }),
    act: body => change(body.token, roomCode(body), (room, user, now) => act(room, user, body, now)),
    async floor({ token }) {
      const found = typeof token === 'string' && token && await db('tc_floor', { p_token: sha(token) });
      if (!found) throw new HttpError(401, 'Bạn cần đăng nhập');
      if (!found.admin) throw new HttpError(403, 'Chỉ admin mới làm được việc này');
      const now = clock();
      const tables = await Promise.all(found.rooms.map(row => {
        const room = Object.assign(openRoom(row, now), { deltas: [], release: [] });
        catchUp(room, now);
        if (!room.dirty) return overview(room, null, now);
        // Its clock ran out with nobody watching: play that out and save it.
        return change(token, room.code, () => {}, overview).catch(e => {
          if (e.status !== 404) console.error(e);
          return null;
        });
      }));
      return { tables: tables.filter(Boolean), users: found.users };
    },
    async control(body) {
      await admin(body.token);
      if (!Object.hasOwn(controls, body.type)) throw new HttpError(400, 'Không có thao tác này');
      await change(body.token, roomCode(body), (room, user, now) => {
        controls[body.type](room, body, now);
        room.dirty = true;
      });
      return {};
    },
    async chips({ token, id, chips }) {
      await admin(token);
      if (!Number.isInteger(chips) || chips < 0 || chips > MAX_CHIPS) throw new HttpError(400, 'Số chip phải từ 0 đến 1.000.000.000');
      if (!Number.isInteger(id) || !await db('tc_set_chips', { p_id: id, p_chips: chips })) throw new HttpError(404, 'Không có tài khoản này');
      return {};
    },
  };

  return async function handle(body, address) {
    try {
      if (!Object.hasOwn(actions, body.action)) throw new HttpError(404, 'Không có thao tác này');
      return { status: 200, data: await actions[body.action](body, address) };
    } catch (e) {
      if (!e.status) console.error(e);
      return { status: e.status ?? 500, data: { error: e.status ? e.message : 'Máy chủ gặp lỗi' } };
    }
  };
}
