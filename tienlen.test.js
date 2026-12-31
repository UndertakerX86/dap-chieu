import test from 'node:test';
import assert from 'node:assert/strict';
import { TienLen, parse, beats, instantWin } from './supabase/functions/game/tienlen.js';

const set = s => parse(s.split(' '));
const wins = (a, b) => beats(set(a), set(b));

// Deals fixed hands; the filler keeps everyone in the game until the test is over.
const table = (...hands) => {
  const g = new TienLen();
  hands.forEach((_, seat) => g.add({ id: seat, name: 'P' + seat, seat, stack: 2000 }));
  g.start(g.players);
  Object.assign(g, { phase: 'playing', turn: g.players[0], mustPlay: null, winner: null, pile: null, note: '' });
  g.players.forEach((p, i) => Object.assign(p, g.blank(), { stack: 2000, cards: hands[i].split(' ') }));
  return g;
};
const play = (g, i, cards) => g.act(g.players[i], 'play', cards.split(' '));
const pass = (g, i) => g.act(g.players[i], 'pass');
const stacks = g => g.players.map(p => p.stack);

test('sets', () => {
  assert.equal(set('3s').type, 'single');
  assert.equal(set('3s 4d 5h').type, 'straight');
  assert.equal(set('5h 4d 4s 3d 3s 5s').type, 'pairs');
  assert.equal(set('9s 9c 9d 9h').type, 'quad');
  for (const bad of ['3s 4s', 'Ks As 2s', '3s 3d 4s 4d', 'Ks Kd As Ad 2s 2d', '3s 4s 6s']) assert.equal(set(bad), null, bad);
});

test('what beats what', () => {
  assert.ok(wins('3h', '3d') && wins('2s', 'Ah') && wins('4s 5s 6h', '4h 5h 6d'));
  assert.ok(!wins('4s 5s 6s 7s', '3s 4d 5d'), 'straights must be the same length');
  const three = '3s 3c 4s 4c 5s 5c', four = '6s 6c 7s 7c 8s 8c 9s 9c', quad = 'Ts Tc Td Th';
  assert.ok(wins(three, '2h') && !wins(three, '2s 2h') && !wins(three, 'Ah'));
  assert.ok(wins(quad, '2h') && wins(quad, '2s 2h') && wins(quad, three) && !wins(quad, four));
  assert.ok(wins(four, '2s 2h') && wins(four, three) && wins(four, quad));
  assert.ok(!wins(quad, '2s 2c 2h') && !wins(quad, 'As Ac'));
});

test('instant wins', () => {
  assert.equal(instantWin('3s 4s 5s 6s 7s 8s 9s Ts Js Qs Ks Ad Ah'.split(' ')), 'Sảnh rồng');
  assert.equal(instantWin('2s 2c 2d 2h 3s 4s 6s 7s 8s 9s Ts Qs Ks'.split(' ')), 'Tứ quý heo');
  assert.equal(instantWin('3s 3c 4s 4c 5s 5c 6s 6c 7s 7c 9s Ts Qs'.split(' ')), 'Năm đôi thông');
  assert.equal(instantWin('3s 3c 5s 5c 7s 7c 9s 9c Js Jc Ks Kc As'.split(' ')), 'Sáu đôi');
  assert.equal(instantWin('3s 3c 5s 5c 7s 7c 9s 9c Js Jc Ks Qc As'.split(' ')), '');
});

test('first lead must contain the lowest card, and the winner leads next', () => {
  const g = new TienLen();
  [0, 1].forEach(seat => g.add({ id: seat, name: 'P' + seat, seat, stack: 2000 }));
  do { g.winner = null; g.start(g.players); } while (g.phase === 'done');
  const p = g.turn;
  assert.ok(p.cards.includes(g.mustPlay));
  assert.throws(() => g.act(p, 'play', [p.cards[5]]));
  g.act(p, 'play', [g.mustPlay]);
  g.winner = g.players[1];
  do { g.winner = g.players[1]; g.start(g.players); } while (g.phase === 'done');
  assert.equal(g.turn, g.players[1]);
  assert.equal(g.mustPlay, null);
});

test('passing locks you out until the round ends', () => {
  const g = table('3s 9s Ks', '4s Ts As', '5s Js Qs');
  play(g, 0, '3s');
  pass(g, 1);
  play(g, 2, '5s');
  play(g, 0, '9s');
  assert.equal(g.turn, g.players[2], 'player 1 is skipped');
  pass(g, 2);
  assert.equal(g.turn, g.players[0]);
  assert.throws(() => pass(g, 0), 'the leader cannot pass');
});

test('stacked chops: the last one chopped pays for everything', () => {
  const g = table('2h 3s 4s', '5s 5c 6s 6c 7s 7c 9s Js', 'Ts Tc Td Th 3d 4d');
  play(g, 0, '2h');
  play(g, 1, '5s 5c 6s 6c 7s 7c');
  play(g, 2, 'Ts Tc Td Th');
  pass(g, 0);
  pass(g, 1);
  assert.deepEqual(stacks(g), [2000, 1500, 2500]); // red two (2) + three pairs (3)
});

test('four pairs in a row may come back after passing, but nothing else may', () => {
  const g = table('3s 2h 4s', '6s 6c 7s 7c 8s 8c 9s 9c Ks', '5s Qs Qd');
  play(g, 0, '3s');
  pass(g, 1);
  pass(g, 2);
  play(g, 0, '4s');
  pass(g, 1);
  play(g, 2, '5s');
  play(g, 0, '2h');
  assert.equal(g.phase, 'playing');
  assert.equal(g.turn, g.players[1], 'gets one more turn');
  assert.throws(() => play(g, 1, 'Ks'));
  play(g, 1, '6s 6c 7s 7c 8s 8c 9s 9c');
  pass(g, 2);
  assert.equal(g.players[0].won, -200);
});

test('places, payouts and a two left in hand', () => {
  const g = table('3s', '4s', '5s', '2h 6s');
  play(g, 0, '3s');
  play(g, 1, '4s');
  play(g, 2, '5s');
  assert.deepEqual(g.players.map(p => p.place), ['Nhất', 'Nhì', 'Ba', 'Bét']);
  assert.deepEqual(stacks(g), [2400, 2100, 1900, 1600]); // last pays 2 + red two (2), third pays second 1
});

test('after a player goes out unbeaten, the next player leads', () => {
  const g = table('Ks', '3s 4s', '5s 6s');
  play(g, 0, 'Ks');
  pass(g, 1);
  pass(g, 2);
  assert.equal(g.turn, g.players[1]);
  assert.equal(g.top, null);
});

test('random play: chips are conserved and every hand ends', () => {
  const pick = a => a[Math.floor(Math.random() * a.length)];
  let chops = 0;
  for (let run = 0; run < 1500; run++) {
    const g = new TienLen(), n = 2 + run % 3;
    const all = Array.from({ length: n }, (_, seat) => ({ id: seat, name: 'P' + seat, seat, stack: 1 + Math.floor(Math.random() * 1500) }));
    all.forEach(p => g.add(p));
    const sum = () => all.reduce((s, p) => s + p.stack, 0), before = sum();
    for (let h = 0; h < 4; h++) {
      const dealt = g.players.filter(p => p.stack && !p.left);
      if (dealt.length < 2) break;
      g.start(dealt);
      for (let k = 0; g.phase === 'playing'; k++) {
        assert.ok(k < 1000, 'hand is stuck');
        if (Math.random() < 0.004) { g.remove(pick(g.players.filter(p => !p.left))); continue; }
        const p = g.turn;
        assert.ok(p.cards.length && !p.left);
        const groups = [...new Set(p.cards.map(c => c[0]))].map(r => p.cards.filter(c => c[0] === r));
        const tries = [...p.cards.map(c => [c]), ...groups, ...groups.map((_, i) => groups.slice(i, i + 3).flatMap(x => x.slice(0, 2)))];
        const ok = tries.filter(t => { const s = parse(t); return s && (!g.top || beats(s, g.top)) && (!g.mustPlay || t.includes(g.mustPlay)) && (!p.passed || s.n >= 8); });
        if (ok.length && (!g.top || Math.random() < 0.8)) g.act(p, 'play', pick(ok)); else g.timeOut();
        if (g.chop) chops++;
      }
      assert.equal(sum(), before);
      assert.ok(all.every(p => p.stack >= 0));
      assert.equal(g.dealt.filter(p => p.place === 'Nhất').length, 1);
    }
  }
  assert.ok(chops > 0, 'the run never exercised a chop');
});

test('nobody sees another hand until the game is over, then the leftovers are shown', () => {
  const g = new TienLen();
  for (let i = 0; i < 2; i++) g.add({ id: i, seat: i, name: 'p' + i, stack: 5000 });
  const [a, b] = g.players;
  g.start(g.players);
  Object.assign(g, { phase: 'playing', turn: a, top: null, mustPlay: null, finished: [], dealt: [a, b] });
  a.cards = ['3s'];
  b.cards = ['4s', '2h'];
  assert.equal(g.viewPlayer(b, a).cards, null);
  g.act(a, 'play', ['3s']);
  assert.equal(g.phase, 'done');
  assert.deepEqual(g.viewPlayer(b, a).cards, ['4s', '2h']);
});
