// Accounts, sign-in sessions and chip balances, kept in one SQLite file.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

const START_CHIPS = 10_000, MAX_CHIPS = 1_000_000_000;
export const SESSION_DAYS = 30;
const TRIES = 5, LOCK_MS = 60_000;

const db = new DatabaseSync(process.env.DB_FILE || join(import.meta.dirname, 'data.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, password TEXT NOT NULL,
    chips INTEGER NOT NULL CHECK (chips >= 0), admin INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
`);
db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const derive = promisify(scrypt);
const sha = token => createHash('sha256').update(token).digest('hex'); // a leaked file holds no usable sessions
const keyOf = name => name.normalize('NFKC').toLowerCase();

async function hash(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}
async function matches(password, stored) {
  const [salt, want] = stored.split(':').map(x => Buffer.from(x, 'hex'));
  return timingSafeEqual(await derive(password, salt, 32), want);
}
const nobody = await hash(randomBytes(16).toString('hex')); // unknown names take as long to reject as wrong passwords

function openSession(user) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sha(token), user, Date.now() + SESSION_DAYS * 86_400_000);
  return token;
}

export async function register({ name, password }) {
  name = String(name ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!/^[\p{L}\p{M}\p{N}_ ]{2,16}$/u.test(name)) throw new HttpError(400, 'Tên dài 2 đến 16 ký tự, chỉ gồm chữ, số, dấu cách và _');
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw new HttpError(400, 'Mật khẩu cần ít nhất 8 ký tự');
  const stored = await hash(password);
  try {
    // The first account on a new server belongs to whoever set it up, so it is the admin.
    const { lastInsertRowid } = db.prepare(`INSERT INTO users (name, key, password, chips, admin)
      VALUES (?, ?, ?, ?, NOT EXISTS (SELECT 1 FROM users))`).run(name, keyOf(name), stored, START_CHIPS);
    return openSession(lastInsertRowid);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'Tên này đã có người dùng');
    throw e;
  }
}

const failures = new Map(); // "address name" -> { count, until }
export async function login({ name, password }, address) {
  const key = keyOf(String(name ?? '').trim().replace(/\s+/g, ' ')), slot = `${address} ${key}`;
  if (failures.size > 10_000) failures.clear();
  const f = failures.get(slot) ?? { count: 0, until: 0 };
  if (f.until > Date.now()) throw new HttpError(429, 'Sai quá nhiều lần, chờ 1 phút rồi thử lại');
  // Counted before the slow check, so parallel guesses cannot slip past the limit.
  if (++f.count >= TRIES) Object.assign(f, { count: 0, until: Date.now() + LOCK_MS });
  failures.set(slot, f);
  const user = db.prepare('SELECT id, password FROM users WHERE key = ?').get(key);
  const ok = await matches(String(password ?? '').slice(0, 200), user?.password ?? nobody);
  if (!user || !ok) throw new HttpError(401, 'Sai tên hoặc mật khẩu');
  failures.delete(slot);
  return openSession(user.id);
}

export const logout = token => db.prepare('DELETE FROM sessions WHERE token = ?').run(sha(token));
export const userOf = token => token && db.prepare(`SELECT u.id, u.name, u.chips, u.admin FROM sessions s JOIN users u ON u.id = s.user
  WHERE s.token = ? AND s.expires > ?`).get(sha(token), Date.now());
export const allUsers = () => db.prepare('SELECT id, name, chips, admin FROM users ORDER BY key').all();

export function setChips(id, chips) {
  if (!Number.isInteger(chips) || chips < 0 || chips > MAX_CHIPS) throw new HttpError(400, 'Số chip phải từ 0 đến 1.000.000.000');
  if (!db.prepare('UPDATE users SET chips = ? WHERE id = ?').run(chips, id).changes) throw new HttpError(404, 'Không có tài khoản này');
}

// One hand's results land together or not at all.
export function bank(balances) {
  db.exec('BEGIN');
  try {
    for (const [id, chips] of balances) db.prepare('UPDATE users SET chips = ? WHERE id = ?').run(chips, id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
