// Texas Hold'em no-limit rules. No network, no timers: server.js drives this.
import { Table, shuffled } from './table.js';

export const SB = 10, BB = 20;
const RANKS = '23456789TJQKA', SUITS = 'shdc';

const desc = a => [...a].sort((x, y) => y - x);

function straightHigh(ranks) {
  const s = new Set(ranks);
  if (s.has(14)) s.add(1);
  for (let h = 14; h >= 5; h--) if ([0, 1, 2, 3, 4].every(i => s.has(h - i))) return h;
  return 0;
}

// Best 5 of 7 as [category, ...tiebreakers]; compare element by element.
export function evaluate(cards) {
  const rank = c => RANKS.indexOf(c[0]) + 2;
  const ranks = cards.map(rank);
  const suit = [...SUITS].find(s => cards.filter(c => c[1] === s).length >= 5);
  const flush = suit && desc(cards.filter(c => c[1] === suit).map(rank));
  if (flush && straightHigh(flush)) return [8, straightHigh(flush)];

  const [a, b] = [...new Set(ranks)]
    .map(r => ({ r, n: ranks.filter(x => x === r).length }))
    .sort((x, y) => y.n - x.n || y.r - x.r);
  const kickers = (n, ...used) => desc(ranks.filter(r => !used.includes(r))).slice(0, n);

  if (a.n === 4) return [7, a.r, ...kickers(1, a.r)];
  if (a.n === 3 && b.n >= 2) return [6, a.r, b.r];
  if (flush) return [5, ...flush.slice(0, 5)];
  if (straightHigh(ranks)) return [4, straightHigh(ranks)];
  if (a.n === 3) return [3, a.r, ...kickers(2, a.r)];
  if (a.n === 2 && b.n === 2) return [2, a.r, b.r, ...kickers(1, a.r, b.r)];
  if (a.n === 2) return [1, a.r, ...kickers(3, a.r)];
  return [0, ...kickers(5)];
}

export function compare(x, y) {
  const i = x.findIndex((v, k) => v !== y[k]);
  return i < 0 ? 0 : x[i] - y[i];
}

export function handName([cat, a, b]) {
  const l = r => ({ 11: 'J', 12: 'Q', 13: 'K', 14: 'A' })[r] ?? r;
  return [`Mậu thầu ${l(a)}`, `Đôi ${l(a)}`, `Hai đôi ${l(a)} và ${l(b)}`, `Sám cô ${l(a)}`, `Sảnh tới ${l(a)}`,
    'Thùng', `Cù lũ ${l(a)} và ${l(b)}`, `Tứ quý ${l(a)}`, 'Thùng phá sảnh'][cat];
}

const EMPTY = { bet: 0, total: 0, folded: true, allIn: false, actedAt: null, last: '', won: 0, handName: '' };

export class Game extends Table {
  static seats = 8;
  board = [];
  button = -1; // seat number
  currentBet = 0;
  lastRaise = BB;
  showdown = false;

  blank() { return { ...EMPTY, cards: [] }; }
  busy(p) { return ['playing', 'runout'].includes(this.phase) && !p.folded; }
  get restMs() { return this.showdown ? 8000 : 3500; }

  // A player still in the hand, or with chips in the pot, stays listed until the hand ends.
  remove(p) {
    if (!['playing', 'runout'].includes(this.phase) || (p.folded && !p.total)) {
      this.players = this.players.filter(x => x !== p);
      return;
    }
    p.left = true;
    if (this.phase !== 'playing' || p.allIn || p.folded) return;
    p.folded = true;
    p.last = 'Rời bàn';
    if (this.turn === p || this.live.length === 1) this.advance(p.seat);
  }

  get live() { return this.players.filter(p => !p.folded); }
  get pot() { return this.players.reduce((s, p) => s + p.total, 0); }

  start(dealtIn, deck = shuffled()) {
    if (dealtIn.length < 2) throw new Error('Cần ít nhất 2 người');
    for (const p of this.players) Object.assign(p, this.blank());
    for (const p of dealtIn) Object.assign(p, { folded: false, cards: [deck.pop(), deck.pop()] });
    this.deck = deck;
    this.board = [];
    this.showdown = false;
    this.phase = 'playing';
    // shortcut: the button just moves to the next dealt-in player, use dead-button rules for tournaments
    this.button = this.after(this.button, dealtIn).seat;
    const sb = dealtIn.length === 2 ? this.after(this.button - 1, dealtIn) : this.after(this.button, dealtIn);
    const bb = this.after(sb.seat, dealtIn);
    this.pay(sb, SB);
    this.pay(bb, BB);
    this.currentBet = this.lastRaise = BB;
    this.advance(bb.seat);
  }

  pay(p, amount) {
    const paid = Math.min(amount, p.stack);
    p.stack -= paid;
    p.bet += paid;
    p.total += paid;
    if (!p.stack) { p.allIn = true; p.last = 'Tất tay'; }
  }

  options(p) {
    const maxTo = p.bet + p.stack;
    return {
      toCall: Math.min(this.currentBet - p.bet, p.stack),
      minTo: Math.min(this.currentBet + this.lastRaise, maxTo),
      maxTo,
      // An all-in below a full raise does not let players who already acted raise again.
      canRaise: maxTo > this.currentBet && this.live.some(o => o !== p && !o.allIn) &&
        (p.actedAt === null || this.currentBet - p.actedAt >= this.lastRaise),
    };
  }

  act(p, type, amount) {
    if (this.phase !== 'playing' || this.turn !== p) throw new Error('Chưa tới lượt bạn');
    const o = this.options(p);
    if (type === 'fold') {
      p.folded = true;
      p.last = 'Bỏ bài';
    } else if (type === 'check') {
      if (o.toCall) throw new Error('Phải theo cược hoặc bỏ bài');
      p.last = 'Xem';
    } else if (type === 'call') {
      if (!o.toCall) throw new Error('Không có cược để theo');
      p.last = 'Theo';
      this.pay(p, o.toCall);
    } else if (type === 'raise') {
      if (!o.canRaise) throw new Error('Lượt này không tố được');
      if (!Number.isInteger(amount) || amount < o.minTo || amount > o.maxTo)
        throw new Error(`Mức tố phải từ ${o.minTo} đến ${o.maxTo}`);
      p.last = this.currentBet ? 'Tố' : 'Cược';
      this.pay(p, amount - p.bet);
      this.lastRaise = Math.max(this.lastRaise, amount - this.currentBet);
      this.currentBet = amount;
    } else throw new Error('Thao tác không hợp lệ');
    p.actedAt = this.currentBet;
    this.advance(p.seat);
  }

  advance(fromSeat) {
    this.seq++;
    const live = this.live;
    if (live.length === 1) return this.settle();
    const canAct = live.filter(p => !p.allIn);
    const pending = canAct.filter(p => canAct.length > 1
      ? p.actedAt === null || p.bet < this.currentBet
      : live.some(o => o.bet > p.bet));
    if (pending.length) { this.turn = this.after(fromSeat, pending); return; }

    this.turn = null;
    this.currentBet = 0;
    this.lastRaise = BB;
    for (const p of this.players) {
      p.bet = 0;
      p.actedAt = null;
      if (!p.folded && !p.allIn) p.last = '';
    }
    if (this.board.length === 5) return this.settle();
    if (canAct.length < 2) { this.phase = 'runout'; return; }
    this.deal();
    this.advance(this.button);
  }

  deal() { for (let n = this.board.length ? 1 : 3; n--;) this.board.push(this.deck.pop()); }

  // Everyone is all-in: called once per street so players can watch the board.
  runoutStep() {
    this.seq++;
    if (this.board.length < 5) this.deal(); else this.settle();
  }

  settle() {
    this.phase = 'done';
    this.turn = null;
    for (const p of this.players) p.bet = 0;
    const live = this.live;
    this.showdown = live.length > 1;

    // Give back the part of a bet nobody matched.
    const [top, second] = [...this.players].sort((a, b) => b.total - a.total);
    if (!top.folded) {
      const extra = top.total - second.total;
      top.stack += extra;
      top.total -= extra;
    }

    if (this.showdown) for (const p of live) {
      p.score = evaluate([...p.cards, ...this.board]);
      p.handName = handName(p.score);
    }
    // One pot per distinct all-in level; odd chips go to the first winner after the button.
    const order = [...live.filter(p => p.seat > this.button), ...live.filter(p => p.seat <= this.button)];
    const levels = [...new Set(live.map(p => p.total))].sort((a, b) => a - b);
    let prev = 0;
    for (const level of levels) {
      const cap = level === levels.at(-1) ? Infinity : level; // folded chips above the last level join it
      const pot = this.players.reduce((s, p) => s + Math.min(p.total, cap) - Math.min(p.total, prev), 0);
      let winners = order.filter(p => p.total >= level);
      if (this.showdown) {
        const best = winners.map(p => p.score).reduce((a, b) => compare(a, b) >= 0 ? a : b);
        winners = winners.filter(p => compare(p.score, best) === 0);
      }
      winners.forEach((p, i) => {
        const share = Math.floor(pot / winners.length) + (i < pot % winners.length ? 1 : 0);
        p.stack += share;
        p.won += share;
      });
      prev = level;
    }
  }

  timeOut() { this.act(this.turn, this.options(this.turn).toCall ? 'fold' : 'check'); }

  view(me) {
    return {
      board: this.board, pot: this.pot, button: this.button, currentBet: this.currentBet, blinds: [SB, BB],
      options: this.turn === me ? this.options(me) : null,
    };
  }
  viewPlayer(p, me) {
    const open = (this.showdown || this.phase === 'runout') && !p.folded;
    return { bet: p.bet, out: p.folded, handName: p.handName, dealt: p.cards.length > 0, cards: p === me || open ? p.cards : null };
  }
}
