// How the machine plays, and what the hint button suggests. It sees only what a person in that seat would see.
import { beats, parse } from './supabase/functions/game/tienlen.js';
import { compare, evaluate } from './supabase/functions/game/poker.js';
import { randomInt, shuffled } from './supabase/functions/game/table.js';

export { parse };

// ---- Tiến Lên ----

const TWO = 12;
const rank = c => parse([c]).top >> 2;

// Every different set these cards allow. Where only the top card matters, the rest are the lowest ones.
export function plays(cards, { top = null, mustPlay = null, onlyChop = false } = {}) {
  const at = Array.from({ length: 13 }, () => []), out = [];
  for (const c of lowFirst(cards)) at[rank(c)].push(c);
  const endings = (g, n) => g.length < n ? [] : g.slice(n - 1).map(c => [...g.slice(0, n - 1), c]);
  for (const g of at) for (let n = 1; n <= 4; n++) out.push(...endings(g, n));
  for (const n of [1, 2]) for (let low = 0; low < TWO; low++) {
    const run = [];
    for (let r = low; r < TWO && at[r].length >= n; r++) {
      if (r - low >= 2) out.push(...endings(at[r], n).map(end => [...run, ...end]));
      run.push(...at[r].slice(0, n));
    }
  }
  return out.map(parse).filter(s => (!mustPlay || s.cards.includes(mustPlay)) && (!top || beats(s, top)) && (!onlyChop || s.type === 'pairs' && s.n >= 8));
}
const lowFirst = cards => [...cards].sort((a, b) => parse([a]).top - parse([b]).top);

// The fewest sets that empty a hand, from how many cards it has of each rank.
const known = new Map();
function setsLeft(n) {
  const low = n.findIndex(Boolean);
  if (low < 0) return 0;
  const key = n.join('');
  if (known.has(key)) return known.get(key);
  let best = Infinity;
  const without = (from, to, each) => 1 + setsLeft(n.map((x, r) => r >= from && r <= to ? x - each : x));
  for (let k = 1; k <= n[low]; k++) best = Math.min(best, without(low, low, k));
  for (const each of [1, 2]) for (let r = low; r < TWO && n[r] >= each; r++) if (r - low >= 2) best = Math.min(best, without(low, r, each));
  if (known.size > 50_000) known.clear();
  known.set(key, best);
  return best;
}
const handSets = cards => {
  const n = Array(13).fill(0);
  for (const c of cards) n[rank(c)]++;
  return setsLeft(n);
};

// Legal sets, best first. `rivals` is how many cards each opponent still holds. Lower scores are better;
// `pass` is what doing nothing would score.
export function rate(cards, table = {}, rivals = []) {
  const { top = null } = table, now = handSets(cards), fewest = Math.min(...rivals, 13);
  const list = plays(cards, table).map(set => {
    const rest = cards.filter(c => !set.cards.includes(c)), r = set.top >> 2;
    if (!rest.length) return { ...set, score: -1000 };
    const bomb = set.type === 'quad' || set.type === 'pairs', twos = set.cards.filter(c => rank(c) === TWO).length;
    let score = 10 * handSets(rest) + r * .4 + twos * (now > 3 ? 8 : 2);
    if (top) score += bomb ? -25 : 0; // a bomb only ever lands on a two or another bomb
    else {
      score += (bomb ? 12 : 0) - set.n;
      if (set.type === 'single' && fewest === 1) score += 30 - r * 2; // whoever has one card left must not get to use it
    }
    return { ...set, score };
  }).sort((a, b) => a.score - b.score);
  return { list, pass: 10 * now + (fewest <= 3 ? 15 : 1) };
}

export function tienLenMove(game, me) {
  const rivals = game.active.filter(p => p !== me).map(p => p.cards.length);
  const { list, pass } = rate(me.cards, { top: game.top, mustPlay: game.mustPlay, onlyChop: me.passed }, rivals);
  return list.length && (!game.top || list[0].score < pass) ? ['play', list[0].cards] : ['pass'];
}

// ---- Poker ----

// How often this hand wins against that many unknown ones, by dealing out the rest many times.
export function equity(cards, board, rivals, deals = 160) {
  const seen = new Set([...cards, ...board]);
  let won = 0;
  for (let n = 0; n < deals; n++) {
    const deck = shuffled().filter(c => !seen.has(c)), full = [...board, ...deck.splice(0, 5 - board.length)], mine = evaluate([...cards, ...full]);
    let ties = 1;
    for (let i = 0; i < rivals && ties; i++) {
      const d = compare(evaluate([...deck.splice(0, 2), ...full]), mine);
      if (d > 0) ties = 0; else if (!d) ties++;
    }
    if (ties) won += 1 / ties;
  }
  return won / deals;
}

export function pokerMove(game, me, chance = () => randomInt(1000) / 1000) {
  const o = game.options(me), rivals = game.live.length - 1, pot = game.pot;
  const win = equity(me.cards, game.board, rivals), edge = win * (rivals + 1); // 1 is an average hand
  const raise = () => {
    const to = Math.round((game.currentBet + (.45 + chance() * .4) * (pot + o.toCall)) / 10) * 10;
    return ['raise', Math.max(o.minTo, Math.min(o.maxTo, to))];
  };
  const cheap = o.minTo - me.bet <= me.stack * .3;
  if (!o.toCall) return o.canRaise && cheap && (edge > 1.45 ? chance() < .75 : chance() < .07) ? raise() : ['check'];
  // People bet with better hands than random ones, so a big price needs more than the plain odds.
  const need = o.toCall / (pot + o.toCall) + .03 + .22 * Math.min(1, o.toCall / me.stack);
  if (win < need) return ['fold'];
  return o.canRaise && edge > 1.7 && (cheap || win > .75) && chance() < .45 ? raise() : ['call'];
}

// ---- dice: no skill in it, so the machine just spreads a few chips ----

export function diceBets(game, me) {
  const doors = Object.keys(game.rules.doors), bets = {};
  for (let n = 1 + randomInt(2), left = me.stack; n--;) {
    const chips = Math.min([100, 200, 500, 500, 1000][randomInt(5)], left), door = doors[randomInt(doors.length)];
    if (chips) bets[door] = (bets[door] ?? 0) + chips;
    left -= chips;
  }
  return bets;
}
