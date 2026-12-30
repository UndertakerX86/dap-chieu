import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const port = 38917, base = `http://127.0.0.1:${port}`;
let child;
before(async () => {
  child = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: port, DB_FILE: ':memory:' }, cwd: import.meta.dirname });
  child.stderr.pipe(process.stderr);
  await new Promise(ok => child.stdout.once('data', ok));
});
after(() => child.kill());

function client() {
  let cookie = '';
  return async (path, body) => {
    const headers = { cookie, 'content-type': 'application/json' };
    const r = await fetch(base + path, body ? { method: 'POST', body: JSON.stringify(body), headers } : { headers });
    cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return { status: r.status, ...await r.json() };
  };
}
const newUser = async name => {
  const c = client();
  assert.equal((await c('/api/register', { name, password: 'test-only-pass' })).status, 200);
  return c;
};
const me = v => v.players.find(p => p.id === v.you);
let boss, an, binh;

test('sign up and sign in', async () => {
  boss = await newUser('Chủ Nhà');
  an = await newUser('An An');
  binh = await newUser('Bình');
  assert.equal((await boss('/api/me')).admin, true, 'first account is the admin');
  assert.equal((await an('/api/me')).admin, false);
  const c = client();
  assert.equal((await c('/api/me')).status, 401);
  assert.equal((await c('/api/register', { name: 'an AN', password: 'test-only-pass' })).status, 409, 'names ignore case');
  assert.equal((await c('/api/register', { name: 'Chi', password: 'short' })).status, 400);
  assert.equal((await c('/api/register', { name: '<b>x</b>', password: 'test-only-pass' })).status, 400);
  assert.equal((await c('/api/login', { name: 'AN AN', password: 'test-only-pass' })).status, 200);
  assert.equal((await c('/api/me')).name, 'An An');
  await c('/api/logout', {});
  assert.equal((await c('/api/me')).status, 401);
});

test('guessing a password gets locked out', async () => {
  const c = client(), codes = [];
  for (let i = 0; i < 6; i++) codes.push((await c('/api/login', { name: 'Bình', password: 'wrong-guess' })).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429]);
});

test('only the admin can list accounts or change chips', async () => {
  assert.equal((await an('/api/admin/users')).status, 403);
  assert.equal((await an('/api/admin/chips', { id: 2, chips: 999999 })).status, 403);
  const { users } = await boss('/api/admin/users');
  assert.ok(users.every(u => !('password' in u)));
  const { id } = users.find(u => u.name === 'An An');
  for (const bad of [-1, 1.5, '50', null, 1e12]) assert.equal((await boss('/api/admin/chips', { id, chips: bad })).status, 400);
  assert.equal((await boss('/api/admin/chips', { id, chips: 5000 })).status, 200);
  assert.equal((await an('/api/me')).chips, 5000);
});

test('hidden cards, one table per account, and an admin change during a hand', async () => {
  const { room } = await an('/api/create', { game: 'poker' });
  await binh('/api/join', { room });
  assert.equal((await an('/api/create', { game: 'poker' })).status, 409, 'cannot sit at two tables');
  await an('/api/act', { room, type: 'start' });
  const views = [await an(`/api/state?room=${room}`), await binh(`/api/state?room=${room}`)];
  for (const v of views) {
    assert.equal(me(v).cards.length, 2);
    assert.equal(v.players.find(p => p.id !== v.you).cards, null);
  }
  assert.equal((await boss(`/api/state?room=${room}`)).status, 403);
  assert.equal((await binh('/api/act', { room, type: 'raise', amount: 100 })).status, 400, 'out of turn');

  // An has 10 in the pot; the admin sets 7000 now, then An loses the 10.
  const { users } = await boss('/api/admin/users');
  await boss('/api/admin/chips', { id: users.find(u => u.name === 'An An').id, chips: 7000 });
  assert.equal(me(await an(`/api/state?room=${room}`)).stack, 4990);
  await an('/api/act', { room, type: 'fold' });
  assert.equal(me(await an(`/api/state?room=${room}`)).stack, 6990);
  assert.equal((await an('/api/me')).chips, 6990);
  assert.equal((await binh('/api/me')).chips, 10010);
  await an('/api/act', { room, type: 'leave' });
  await binh('/api/act', { room, type: 'leave' });
  assert.equal((await an(`/api/state?room=${room}`)).status, 404, 'empty rooms close');
});

test('leaving mid-hand forfeits, and frees the seat', async () => {
  const { room } = await an('/api/create', { game: 'tienlen' });
  await binh('/api/join', { room });
  await an('/api/act', { room, type: 'start' });
  const v = await an(`/api/state?room=${room}`);
  assert.equal(v.players.find(p => p.id !== v.you).cards, null);
  if (v.phase === 'playing') assert.equal(me(v).cards.length, 13);
  await an('/api/act', { room, type: 'leave' });
  const [a, b] = [await an('/api/me'), await binh('/api/me')];
  assert.equal(a.room, null);
  assert.equal(a.chips + b.chips, 17000);
  if (v.phase === 'playing') assert.ok(a.chips < 6990);
  assert.equal((await an('/api/create', { game: 'poker' })).status, 200);
});
