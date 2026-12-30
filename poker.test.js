import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, evaluate, compare } from './supabase/functions/game/poker.js';

const hand = s => evaluate(s.split(' '));
const table = (...stacks) => {
  const g = new Game();
  stacks.forEach((stack, seat) => g.add({ id: seat, seat, stack }));
  return g;
};
// Deck is popped from the end: two cards per player in seat order, then the board.
const deck = s => s.split(' ').reverse();

test('hand ranking', () => {
  const ordered = [
    'As Kd 9h 7c 5s 3d 2h', '2s 2d Ah Kc 9s 7d 5h', '3s 3d 2h 2c As 9d 7h', '2s 2d 2h Ac Ks 9d 7h',
    'As 2d 3h 4c 5s Kd Qh', '2s 3d 4h 5c 6s Kd Qh', '2s 4s 6s 8s Ts Ad Ah', '2s 2d 2h 3c 3s 9d 7h',
    '2s 2d 2h 2c 3s 9d 7h', 'As 2s 3s 4s 5s Kd Qh', 'As Ks Qs Js Ts 2d 3h',
  ].map(hand);
  for (let i = 1; i < ordered.length; i++) assert.ok(compare(ordered[i], ordered[i - 1]) > 0, `rank ${i}`);
  assert.deepEqual(hand('As Ad Kh Kc Qs Qd Jh'), [2, 14, 13, 12]); // third pair is a kicker
  assert.deepEqual(hand('As Ad Ah Kc Ks Kd Jh'), [6, 14, 13]); // two trips make a full house
});

test('heads-up: button posts the small blind, acts first preflop and last after', () => {
  const g = table(1000, 1000);
  g.start(g.players);
  assert.equal(g.button, 0);
  assert.equal(g.players[0].bet, 10);
  assert.equal(g.turn, g.players[0]);
  g.act(g.players[0], 'call');
  assert.equal(g.turn, g.players[1], 'big blind keeps the option');
  g.act(g.players[1], 'check');
  assert.equal(g.board.length, 3);
  assert.equal(g.turn, g.players[1]);
});

test('side pots: short stack wins only what it matched', () => {
  const g = table(100, 300, 500);
  g.start(g.players, deck('As Ad Ks Kd Qs Qd 2h 3h 7c 8c Tc'));
  const [a, b, c] = g.players;
  g.act(a, 'raise', 100);
  g.act(b, 'raise', 300);
  g.act(c, 'call');
  while (g.phase === 'runout') g.runoutStep();
  assert.deepEqual([a.stack, b.stack, c.stack], [300, 400, 200]);
});

test('unmatched chips come back and are not counted as winnings', () => {
  const g = table(100, 1000);
  g.start(g.players, deck('As Ad Ks Kd 2h 3h 7c 8c Tc'));
  g.act(g.players[0], 'raise', 100);
  g.act(g.players[1], 'call');
  while (g.phase === 'runout') g.runoutStep();
  assert.deepEqual(g.players.map(p => [p.stack, p.won]), [[200, 200], [900, 0]]);
});

test('an all-in below a full raise does not reopen raising', () => {
  const g = table(1000, 1000, 130);
  g.start(g.players);
  const [a, b, c] = g.players;
  g.act(a, 'raise', 100);
  g.act(b, 'call');
  g.act(c, 'raise', 130);
  assert.equal(g.turn, a);
  assert.equal(g.options(a).canRaise, false);
  assert.throws(() => g.act(a, 'raise', 400));
  g.act(a, 'call');
});

test('random play never creates or loses chips, and every hand ends', () => {
  const pick = a => a[Math.floor(Math.random() * a.length)];
  for (let run = 0; run < 3000; run++) {
    const g = table(...Array.from({ length: 2 + run % 7 }, () => 1 + Math.floor(Math.random() * 400)));
    const all = g.players;
    const sum = () => all.reduce((s, p) => s + p.stack, 0);
    for (let h = 0; h < 5; h++) {
      const dealt = g.players.filter(p => p.stack && !p.left);
      if (dealt.length < 2) break;
      const before = sum();
      g.start(dealt);
      for (let n = 0; g.phase !== 'done'; n++) {
        assert.ok(n < 500, 'hand is stuck');
        if (g.phase === 'runout') { g.runoutStep(); continue; }
        if (Math.random() < 0.03) { g.remove(pick(g.players.filter(p => !p.left))); continue; }
        const p = g.turn, o = g.options(p);
        assert.ok(!p.folded && !p.allIn);
        const type = pick(['fold', o.toCall ? 'call' : 'check', 'call', 'raise']);
        if (type === 'raise' && o.canRaise) g.act(p, 'raise', pick([o.minTo, o.maxTo]));
        else g.act(p, type === 'fold' ? 'fold' : o.toCall ? 'call' : 'check');
      }
      assert.equal(sum(), before);
      assert.ok(all.every(p => p.stack >= 0 && Number.isInteger(p.stack)));
    }
  }
});
