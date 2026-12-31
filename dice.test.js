import test from 'node:test';
import assert from 'node:assert/strict';
import { BauCua, TaiXiu, XocDia } from './supabase/functions/game/dice.js';

const seated = (Rules, n = 1) => {
  const g = new Rules();
  for (let i = 0; i < n; i++) g.add({ id: i, seat: i, name: 'p' + i, stack: 1000, sitOut: false, online: true });
  g.start(g.players);
  return g;
};
function every(rules) {
  let all = [[]];
  for (let i = 0; i < rules.dice; i++) all = all.flatMap(x => Array.from({ length: rules.faces }, (_, f) => [...x, f + rules.low]));
  return all;
}
const worth = (rules, door) => every(rules).reduce((s, d) => s + (rules.wins(d, door) || -1), 0) / every(rules).length;

test('each door pays what the page says, and never more than it is worth', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(worth(TaiXiu.rules, 'tai'), -6 / 216);
  near(worth(TaiXiu.rules, 'xiu'), -6 / 216);
  near(worth(TaiXiu.rules, 'bao'), (6 * 30 - 210) / 216);
  for (const door of Object.keys(XocDia.rules.doors)) near(worth(XocDia.rules, door), 0);
  for (const door of Object.keys(BauCua.rules.doors)) near(worth(BauCua.rules, door), -17 / 216);
});

test('Tài Xỉu: a win, a loss, and three of a kind beating both', () => {
  for (const [dice, won, note] of [[[4, 4, 3], 100, '11 điểm, Tài'], [[4, 3, 3], -200, '10 điểm, Xỉu'], [[6, 6, 6], -200, 'Bão 6']]) {
    const g = seated(TaiXiu), [p] = g.players;
    g.act(p, 'bet', dice[0] === 6 ? { tai: 100, xiu: 100 } : { tai: won > 0 ? 100 : 200 });
    g.roll(dice);
    assert.equal(p.won, won);
    assert.equal(p.stack, 1000 + won);
    assert.equal(g.note, note);
  }
  const g = seated(TaiXiu), [p] = g.players;
  g.act(p, 'bet', { bao: 10 });
  g.roll([1, 1, 1]);
  assert.equal(p.won, 300);
});

test('Xóc Đĩa and Bầu Cua results', () => {
  assert.equal(XocDia.rules.say([1, 1, 1, 0]), '3 đỏ 1 trắng, Lẻ');
  assert.equal(XocDia.rules.say([0, 0, 0, 0]), '4 trắng, Chẵn');
  const g = seated(BauCua), [p] = g.players;
  g.act(p, 'bet', { 1: 100, 4: 50 });
  g.roll([1, 1, 3]);
  assert.equal(p.won, 200 - 50);
  assert.deepEqual(g.view(p).doors.filter(d => d.hit).map(d => d.name), ['Cua', 'Cá']);
});

test('a bet replaces the one before, and bad ones change nothing', () => {
  const g = seated(TaiXiu), [p] = g.players;
  g.act(p, 'bet', { tai: 600 });
  g.act(p, 'bet', { xiu: 1000 });
  assert.deepEqual([p.stack, p.bet], [0, 1000]);
  for (const bad of [{ xiu: 1001 }, { tai: -5 }, { tai: 1.5 }, { tai: '5' }, { nope: 5 }, { constructor: 5 }, { tai: NaN }, { tai: 600, xiu: 600 }, 'tai', [5]])
    assert.throws(() => g.act(p, 'bet', bad), JSON.stringify(bad));
  assert.deepEqual([p.stack, p.bet, p.bets], [0, 1000, { xiu: 1000 }]);
  g.act(p, 'bet', undefined);
  assert.deepEqual([p.stack, p.bet], [1000, 0]);
  g.roll();
  assert.throws(() => g.act(p, 'bet', { tai: 5 }), /hết giờ/);
});

test('the bowl opens once everyone here is ready, and changing a bet takes that back', () => {
  const g = seated(XocDia, 3), [a, b, c] = g.players;
  c.online = false;
  g.act(a, 'open');
  g.act(a, 'bet', { le: 10 });
  g.act(b, 'open');
  assert.equal(g.phase, 'betting');
  g.act(a, 'open');
  assert.equal(g.phase, 'done');
});

test('leaving before the bowl opens gives the bet back; three rounds without betting is a rest', () => {
  const g = seated(TaiXiu, 2), [a, b] = g.players;
  g.act(a, 'bet', { tai: 400 });
  g.remove(a);
  assert.equal(a.stack, 1000);
  for (let i = 0; i < 3; i++) { assert.equal(b.sitOut, false); if (i) g.start(g.players); g.roll(); }
  assert.equal(b.sitOut, true);
});
