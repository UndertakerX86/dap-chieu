import test from 'node:test';
import assert from 'node:assert/strict';
import { equity, plays, rate, tienLenMove } from './bot.js';
import { Practice } from './practice.js';
import { beats, parse, TienLen } from './supabase/functions/game/tienlen.js';
import { randomInt } from './supabase/functions/game/table.js';

test('randomInt is even and stays in range', () => {
  const n = Array(6).fill(0);
  for (let i = 0; i < 60_000; i++) n[randomInt(6)]++;
  assert.ok(n.every(x => Math.abs(x - 10_000) < 600), n.join());
});

test('hints are legal, best first, and find a chop', () => {
  const hand = ['3s', '3c', '4s', '4d', '5s', '5h', '9c', 'Kd', '2s'];
  for (const s of plays(hand)) assert.ok(parse(s.cards));
  assert.equal(rate(hand, { top: parse(['2h']) }).list[0].type, 'pairs');
  const low = parse(['8s']);
  assert.ok(rate(hand, { top: low }).list.every(s => beats(s, low)));
  assert.deepEqual(rate(hand, { top: low }).list[0].cards, ['9c']);
  assert.deepEqual(rate(['7s', '8s', '9d'], {}).list[0].cards, ['7s', '8s', '9d']);
  assert.ok(rate(hand, { mustPlay: '3s' }).list.every(s => s.cards.includes('3s')));
  assert.equal(rate(hand, { top: low, onlyChop: true }).list.length, 0);
});

test('the machine beats someone who only plays the lowest card', () => {
  let first = 0;
  for (let h = 0; h < 150; h++) {
    const g = new TienLen();
    for (let i = 0; i < 4; i++) g.add({ id: i, seat: i, name: 'p' + i, stack: 1e6, sitOut: false, online: true });
    g.start(g.players);
    while (g.phase === 'playing') {
      const p = g.turn;
      if (p.seat === 0) g.act(p, ...tienLenMove(g, p));
      else { const s = plays(p.cards, { top: g.top, mustPlay: g.mustPlay, onlyChop: p.passed })[0]; if (s) g.act(p, 'play', s.cards); else g.act(p, 'pass'); }
    }
    if (g.winner.seat === 0) first++;
  }
  assert.ok(first > 60, `won ${first} of 150, chance is 37`);
});

test('equity knows a strong hand from a weak one', () => {
  assert.ok(equity(['As', 'Ah'], [], 1) > .7);
  assert.ok(equity(['2s', '7h'], [], 3) < .3);
});

for (const kind of ['tienlen', 'poker', 'taixiu', 'xocdia', 'baucua']) test(`practice ${kind} runs hand after hand without a stuck table`, async () => {
  let hands = 0, was = '', table;
  await new Promise((done, fail) => {
    const p = table = new Practice(kind, 'Bạn', { pace: 0, show: v => {
      if (v.phase === 'done' && was !== 'done' && ++hands === 12) { setTimeout(done); }
      was = v.phase;
      for (const x of v.players) if (x.id !== v.you && x.cards && v.phase === 'playing') fail(new Error('shows a hidden hand'));
      if (v.turn === v.you || v.phase === 'betting' && !v.ready) setTimeout(() => {
        const g = p.game;
        try {
          if (g.phase === 'betting' && !p.me.ready) { p.act({ type: 'bet', bets: { [v.doors[0].id]: Math.min(100, p.me.stack + p.me.bet) } }); p.act({ type: 'open' }); }
          else if (g.turn === p.me) p.act(kind === 'tienlen' ? (([type, cards]) => ({ type, cards }))(tienLenMove(g, p.me)) : { type: v.options.toCall ? 'call' : 'check' });
        } catch (e) { fail(e); }
      });
    } });
  }).finally(() => table.stop());
  assert.ok(hands >= 12);
});
