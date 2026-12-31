// Runs the real request handler against a stand-in for the SQL functions, with a clock the test controls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeGame, pack, unpack } from './supabase/functions/game/game.js';

function fakeDb(clock) {
  const users = [], sessions = new Map(), rooms = new Map(), slots = new Map();
  const copy = x => JSON.parse(JSON.stringify(x));
  const calls = {
    tc_attempt({ p_slot, p_max, p_seconds }) {
      const s = slots.get(p_slot);
      if (!s || s.until < clock()) slots.set(p_slot, { count: 1, until: clock() + p_seconds * 1000 }); else s.count++;
      return slots.get(p_slot).count <= p_max;
    },
    tc_clear({ p_slot }) { slots.delete(p_slot); },
    tc_register({ p_name, p_key, p_password, p_chips }) {
      if (users.some(u => u.key === p_key)) return null;
      return users.push({ id: users.length + 1, name: p_name, key: p_key, password: p_password, chips: p_chips, admin: !users.length, room: null, seen: clock() });
    },
    tc_find: ({ p_key }) => users.find(u => u.key === p_key) ?? null,
    tc_open({ p_user, p_token }) { sessions.set(p_token, p_user); },
    tc_logout({ p_token }) { sessions.delete(p_token); },
    tc_load({ p_token, p_code }) {
      const u = users[sessions.get(p_token) - 1];
      if (!u) return null;
      u.seen = clock();
      const { password, key, seen, ...user } = u, room = rooms.get(p_code ?? u.room) ?? null;
      return { user, room, seated: Object.fromEntries(users.filter(x => room && x.room === room.code).map(x => [x.id, { chips: x.chips, seen: x.seen }])) };
    },
    tc_commit(a) {
      const old = rooms.get(a.p_code);
      if (a.p_version ? old?.version !== a.p_version : old) return 'conflict';
      if (a.p_join && users[a.p_join - 1].room) throw new Error('tc_seated');
      rooms.set(a.p_code, { code: a.p_code, kind: a.p_kind, version: a.p_version + 1, state: a.p_state, deadline: a.p_deadline });
      if (a.p_join) users[a.p_join - 1].room = a.p_code;
      for (const { id, delta } of a.p_deltas) users[id - 1].chips = Math.max(0, users[id - 1].chips + delta);
      for (const id of a.p_release) if (users[id - 1].room === a.p_code) users[id - 1].room = null;
      if (a.p_delete) { rooms.delete(a.p_code); for (const u of users) if (u.room === a.p_code) u.room = null; }
      return 'ok';
    },
    tc_floor({ p_token }) {
      const u = users[sessions.get(p_token) - 1];
      if (!u?.admin) return u ? { admin: false } : null;
      u.seen = clock();
      const seated = code => Object.fromEntries(users.filter(x => x.room === code).map(x => [x.id, { chips: x.chips, seen: x.seen }]));
      return { admin: true, rooms: [...rooms.values()].map(room => ({ room, seated: seated(room.code) })),
        users: users.map(({ password, key, seen, ...x }) => ({ ...x, idle: Math.floor((clock() - seen) / 1000) })) };
    },
    tc_set_chips({ p_id, p_chips }) { const u = users[p_id - 1]; if (u) u.chips = p_chips; return !!u; },
  };
  const db = async (fn, args = {}) => { await null; return copy(calls[fn](copy(args)) ?? null); };
  return Object.assign(db, { rooms });
}

function world() {
  const w = { now: 1e12 }, clock = () => w.now;
  w.db = fakeDb(clock);
  w.handle = makeGame(w.db, clock);
  w.client = () => {
    let token;
    return async (action, body = {}) => {
      const { status, data } = await w.handle({ token, action, ...body }, '1.2.3.4');
      if (data.token) token = data.token;
      return { status, ...data };
    };
  };
  w.user = async name => {
    const c = w.client();
    assert.equal((await c('register', { name, password: 'test-only-pass' })).status, 200);
    return c;
  };
  // Puts known cards in the saved room, first hand to the first player.
  w.rig = (code, change) => {
    const row = w.db.rooms.get(code), state = unpack(row.state);
    change(state.game);
    row.state = JSON.parse(JSON.stringify(pack(state)));
  };
  return w;
}
const me = v => v.players.find(p => p.id === v.you);

test('saving a game keeps shared players shared', () => {
  const p = { name: 'A', cards: ['3s'] }, top = { by: p };
  const back = unpack(JSON.parse(JSON.stringify(pack({ players: [p], turn: p, top, note: '', none: null, dealt: [p] }))));
  assert.equal(back.turn, back.players[0]);
  assert.equal(back.top.by, back.dealt[0]);
  assert.deepEqual([back.none, back.note, back.turn.cards], [null, '', ['3s']]);
});

test('sign up, sign in, lockout', async () => {
  const w = world(), boss = await w.user('Chủ Nhà'), an = await w.user('An An'), c = w.client();
  assert.deepEqual([(await boss('me')).admin, (await an('me')).admin], [true, false], 'only the first account is admin');
  assert.equal((await c('me')).status, 401);
  assert.equal((await c('register', { name: 'an AN', password: 'test-only-pass' })).status, 409, 'names ignore case');
  assert.equal((await c('register', { name: 'Chi', password: 'short' })).status, 400);
  assert.equal((await c('register', { name: '<b>x</b>', password: 'test-only-pass' })).status, 400);
  assert.equal((await c('login', { name: 'AN AN', password: 'test-only-pass' })).status, 200);
  await c('logout');
  assert.equal((await c('me')).status, 401);
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await c('login', { name: 'An An', password: 'wrong-guess' })).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429]);
  w.now += 61_000;
  assert.equal((await c('login', { name: 'An An', password: 'test-only-pass' })).status, 200);
  assert.equal((await c('toString')).status, 404);
});

test('admin only: listing accounts and setting chips', async () => {
  const w = world(), boss = await w.user('Boss'), an = await w.user('An');
  assert.equal((await an('floor')).status, 403);
  assert.equal((await an('chips', { id: 2, chips: 9 })).status, 403);
  for (const bad of [-1, 1.5, '50', null, 1e12]) assert.equal((await boss('chips', { id: 2, chips: bad })).status, 400);
  assert.equal((await boss('chips', { id: 2, chips: 5000 })).status, 200);
  assert.equal((await an('me')).chips, 5000);
  assert.ok((await boss('floor')).users.every(u => !('password' in u)));
});

test('a poker hand: hidden cards, one table each, admin change mid-hand', async () => {
  const w = world(), an = await w.user('An'), binh = await w.user('Binh'), chi = await w.user('Chi');
  const { room } = await an('create', { game: 'poker' });
  assert.equal((await binh('join', { room })).status, 200);
  assert.equal((await an('create', { game: 'poker' })).status, 409);
  await an('act', { room, type: 'start' });
  for (const c of [an, binh]) {
    const v = await c('state', { room });
    assert.equal(me(v).cards.length, 2);
    assert.equal(v.players.find(p => p.id !== v.you).cards, null);
    assert.ok(!JSON.stringify(v).includes('deck'));
  }
  assert.equal((await chi('state', { room })).status, 403);
  assert.equal((await binh('act', { room, type: 'raise', amount: 100 })).status, 400, 'out of turn');
  await an('chips', { id: 1, chips: 7000 }); // An has 10 in the pot and is about to lose it
  assert.equal(me(await an('act', { room, type: 'fold' })).stack, 9990);
  assert.equal((await an('me')).chips, 6990);
  assert.equal((await binh('me')).chips, 10010);
  assert.equal(me(await an('state', { room })).stack, 6990);
  await an('act', { room, type: 'leave' });
  await binh('act', { room, type: 'leave' });
  assert.equal((await an('state', { room })).status, 404, 'empty rooms close');
});

test('two moves at the same moment: one wins, the other is refused', async () => {
  const w = world(), an = await w.user('An'), binh = await w.user('Binh');
  const { room } = await an('create', { game: 'poker' });
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  const both = await Promise.all([an('act', { room, type: 'fold' }), an('act', { room, type: 'fold' })]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 400]);
  assert.equal((await an('me')).chips + (await binh('me')).chips, 20000);
});

test('leaving mid-hand forfeits and frees the seat', async () => {
  const w = world(), an = await w.user('An'), binh = await w.user('Binh');
  const { room } = await an('create', { game: 'tienlen' });
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  await an('act', { room, type: 'leave' });
  assert.equal((await an('me')).chips + (await binh('me')).chips, 20000);
  assert.equal((await an('create', { game: 'poker' })).status, 200);
});

test('leaving while others play on keeps the seat until that hand is over', async () => {
  const w = world(), [an, binh, chi] = [await w.user('An'), await w.user('Binh'), await w.user('Chi')];
  const { room } = await an('create', { game: 'poker' });
  await binh('join', { room });
  await chi('join', { room });
  await an('act', { room, type: 'start' });
  await an('act', { room, type: 'leave' });
  assert.equal((await an('me')).room, null);
  assert.match((await an('create', { game: 'poker' })).error, /chưa xong/);
  w.now += 31_000; // the next player times out, which ends the hand
  assert.equal((await an('create', { game: 'poker' })).status, 200);
});

test('nobody around: the clock still finishes the hand when someone looks', async () => {
  const w = world(), an = await w.user('An'), binh = await w.user('Binh');
  const { room } = await an('create', { game: 'poker' });
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  w.now += 5 * 60_000;
  const v = await an('state', { room });
  assert.equal(v.phase, 'idle');
  assert.equal((await an('me')).chips + (await binh('me')).chips, 20000);
  w.now += 11 * 60_000;
  assert.equal((await an('state', { room })).players.length, 1, 'long gone players lose their seat');
});

test('playing a 7 after a time-out never throws the 2 as well', async () => {
  const w = world(), an = await w.user('An'), binh = await w.user('Binh');
  const { room } = await an('create', { game: 'tienlen' });
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  w.rig(room, g => {
    const [a, b] = g.players;
    Object.assign(a, { cards: ['3s', '7s', '2h'], sitOut: false });
    Object.assign(b, { cards: ['5s', '6s', '8d', '9d'], sitOut: false });
    Object.assign(g, { phase: 'playing', turn: a, mustPlay: null, top: null, pile: null });
  });
  w.db.rooms.get(room).deadline = w.now + 30_000;
  w.now += 30_100; // An's slow connection misses one turn: the 3 is played for them
  let v = await binh('state', { room });
  assert.deepEqual(v.pile.cards, ['3s']);
  await binh('act', { room, type: 'pass' });
  w.now += 1000;
  v = await an('act', { room, type: 'play', cards: ['7s'] });
  assert.deepEqual(v.pile.cards, ['7s']);
  await binh('act', { room, type: 'pass' });
  w.now += 5000; // An is still thinking
  v = await an('state', { room });
  assert.deepEqual(me(v).cards, ['2h'], 'the 2 stays in hand');
  assert.equal(me(v).sitOut, false);
});

test('admin controls: pause, resume, kick, close, and never any cards', async () => {
  const w = world(), boss = await w.user('Boss'), an = await w.user('An'), binh = await w.user('Binh');
  const { room } = await an('create', { game: 'poker' });
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  const table = async () => (await boss('floor')).tables[0];
  const control = (type, more) => boss('control', { room, type, ...more });
  for (const action of ['floor', 'control']) assert.equal((await an(action, { room, type: 'close' })).status, 403);
  assert.equal((await control('constructor')).status, 400);

  const seen = await table();
  assert.deepEqual([seen.code, seen.pot, seen.players.map(p => p.change)], [room, 30, [-10, -20]]);
  assert.ok(!/cards|deck|board/.test(JSON.stringify(seen)));

  w.now += 10_000;
  assert.equal((await control('pause')).status, 200);
  w.now += 5 * 60_000;
  let v = await an('state', { room });
  assert.deepEqual([v.paused, v.msLeft, v.phase, v.turn], [true, null, 'playing', v.you], 'the clock stands still');
  assert.equal((await an('act', { room, type: 'fold' })).status, 409);
  await control('resume');
  v = await an('state', { room });
  assert.equal(v.msLeft, 20_000, 'the turn goes on with the time it had');

  await control('kick', { id: 2 });
  assert.equal((await control('kick', { id: 2 })).status, 404);
  assert.equal((await an('state', { room })).status, 403);
  assert.deepEqual([(await an('me')).chips, (await binh('me')).chips], [9990, 10010], 'removed mid-hand counts as folding');

  await an('join', { room });
  w.now += 10_000;
  await binh('state', { room });
  await an('state', { room });
  assert.equal((await table()).phase, 'playing');
  await control('close');
  assert.equal((await binh('state', { room })).status, 404);
  assert.deepEqual([(await an('me')).chips, (await binh('me')).chips], [9990, 10010], 'an unfinished hand is refunded');
  assert.deepEqual([(await table()), (await an('me')).room], [undefined, null]);
  assert.equal((await an('create', { game: 'tienlen' })).status, 200);
});

test('leaving a paused table still pays out and does not start the clock', async () => {
  const w = world(), boss = await w.user('Boss'), an = await w.user('An'), binh = await w.user('Binh');
  const { room } = await an('create', { game: 'poker' });
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  await boss('control', { room, type: 'pause' });
  await an('act', { room, type: 'leave' });
  assert.equal((await an('me')).chips + (await binh('me')).chips, 20000);
  w.now += 60_000;
  assert.equal((await binh('state', { room })).phase, 'done');
  await boss('control', { room, type: 'resume' });
  w.now += 60_000;
  assert.equal((await binh('state', { room })).phase, 'idle');
});

test('the control room plays out tables nobody is watching', async () => {
  const w = world(), boss = await w.user('Boss'), an = await w.user('An'), binh = await w.user('Binh');
  const { room } = await an('create', { game: 'poker' });
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  assert.equal((await w.client()('floor')).status, 401);
  w.now += 5 * 60_000;
  assert.equal((await boss('floor')).tables[0].phase, 'idle');
  assert.equal(w.db.rooms.get(room).deadline, null, 'and saves it');
  w.now += 11 * 60_000;
  assert.deepEqual((await boss('floor')).tables, [], 'a table everyone left is closed');
  assert.equal((await an('me')).chips + (await binh('me')).chips, 20000);
});

test('dice: one person can play, bets are banked once and a late arrival may bet', async () => {
  const w = world(), an = await w.user('An'), binh = await w.user('Bình');
  const { room } = await an('create', { game: 'baucua' });
  assert.equal((await an('act', { room, type: 'start' })).phase, 'betting');
  await binh('join', { room });
  const bet = (who, bets) => who('act', { room, type: 'bet', bets });
  assert.equal((await bet(an, { 0: 20_000 })).status, 400);
  await bet(an, { 0: 1000 });
  const mid = (await bet(binh, { 1: 500, 2: 500 }));
  assert.equal(mid.doors[0].total, 1000);
  assert.deepEqual(mid.bets, { 1: 500, 2: 500 });
  assert.deepEqual(mid.dice, []);
  w.now += 21_000;
  const end = (await an('state', { room }));
  assert.equal(end.phase, 'done');
  for (const who of [an, binh]) {
    const me = (await who('state', { room })), p = me.players.find(x => x.id === me.you);
    const won = Object.entries(me.bets).reduce((s, [d, n]) => s + n * (me.dice.filter(x => x === +d).length || -1), 0);
    assert.equal(p.won, won);
    assert.equal((await who('me')).chips, 10_000 + won);
  }
});

test('dice: leaving or closing before the bowl opens costs nothing', async () => {
  const w = world(), an = await w.user('An'), binh = await w.user('Bình');
  const { room } = (await an('create', { game: 'taixiu' }));
  await binh('join', { room });
  await an('act', { room, type: 'start' });
  await an('act', { room, type: 'bet', bets: { tai: 3000 } });
  await binh('act', { room, type: 'bet', bets: { xiu: 3000 } });
  await binh('act', { room, type: 'leave' });
  assert.deepEqual([(await binh('me')).chips, (await binh('me')).room], [10_000, null]);
  await an('control', { room, type: 'close' });
  assert.equal((await an('me')).chips, 10_000);
});

test('a practice table sends the page the same fields as a real one', async () => {
  const { Practice } = await import('./practice.js');
  for (const kind of ['tienlen', 'poker', 'taixiu', 'xocdia', 'baucua']) {
    const w = world(), an = await w.user('An'), binh = await w.user('Bình');
    const { room } = (await an('create', { game: kind }));
    await binh('join', { room });
    const { status, ...real } = await an('act', { room, type: 'start' });
    let mine;
    new Practice(kind, 'An', { show: v => mine ??= v }).stop();
    const keys = o => Object.keys(o).sort().join();
    assert.equal(keys(mine), keys(real), kind);
    assert.equal(keys(mine.players[0]), keys(real.players[0]), kind);
  }
});
