// Tiến Lên Miền Nam rules. No network, no timers: server.js drives this.
import { Table, shuffled } from './table.js';

export const STAKE = 100;
const RANKS = '3456789TJQKA2', SUITS = 'scdh', TWO = 12; // low to high
const rank = c => RANKS.indexOf(c[0]);
const value = c => rank(c) * 4 + SUITS.indexOf(c[1]);
const sorted = cards => [...cards].sort((a, b) => value(a) - value(b));

// Returns { type, n, top, cards } or null when the cards are not a playable set.
export function parse(input) {
  const cards = sorted(input), n = cards.length, r = cards.map(rank);
  const set = type => ({ type, n, top: value(cards[n - 1]), cards });
  if (n && n <= 4 && r[0] === r[n - 1]) return set(['single', 'pair', 'triple', 'quad'][n - 1]);
  if (n < 3 || r[n - 1] === TWO) return null;
  if (r.every((x, i) => x === r[0] + i)) return set('straight');
  if (n >= 6 && n % 2 === 0 && r.every((x, i) => x === r[0] + (i >> 1))) return set('pairs');
  return null;
}

const isBomb = s => s.type === 'quad' || s.type === 'pairs';
const isTwos = s => (s.type === 'single' || s.type === 'pair') && s.top >= TWO * 4;

export function beats(a, b) {
  if (a.type === b.type && a.n === b.n) return a.top > b.top;
  const threePairs = b.type === 'pairs' && b.n === 6;
  if (a.type === 'pairs' && a.n === 6) return isTwos(b) && b.type === 'single';
  if (a.type === 'quad') return isTwos(b) || threePairs;
  if (a.type === 'pairs' && a.n >= 8) return isTwos(b) || threePairs || b.type === 'quad';
  return false;
}

// In stakes: a black two is 1, a red two 2, three pairs in a row 3, bigger bombs 4.
const twosWorth = cards => cards.filter(c => rank(c) === TWO).reduce((s, c) => s + ('dh'.includes(c[1]) ? 2 : 1), 0);
const worth = s => isTwos(s) ? twosWorth(s.cards) : s.n === 6 ? 3 : 4;

const countRanks = cards => cards.reduce((n, c) => (n[rank(c)]++, n), Array(13).fill(0));

function runOfPairs(cards, length) {
  const n = countRanks(cards);
  for (let low = TWO - length; low >= 0; low--)
    if (n.slice(low, low + length).every(x => x >= 2))
      return parse(n.slice(low, low + length).flatMap((_, i) => sorted(cards.filter(c => rank(c) === low + i)).slice(-2)));
  return null;
}

export function instantWin(cards) {
  const n = countRanks(cards);
  if (n[TWO] === 4) return 'Tứ quý heo';
  if (n.slice(0, TWO).every(Boolean)) return 'Sảnh rồng';
  if (runOfPairs(cards, 5)) return 'Năm đôi thông';
  if (n.reduce((s, x) => s + (x >> 1), 0) >= 6) return 'Sáu đôi';
  return '';
}

export class TienLen extends Table {
  static seats = 4;
  dealt = [];
  finished = [];
  quit = [];
  top = null; // the set to beat, null when the player on turn leads
  pile = null; // the last set played, kept on the mat after the round is over
  mustPlay = null; // the very first lead has to include the lowest card dealt
  chop = null;
  winner = null;
  note = '';

  blank() { return { cards: [], passed: false, passedOn: null, last: '', place: '', won: 0 }; }
  get active() { return this.dealt.filter(p => p.cards.length && !p.left); }
  busy(p) { return this.phase === 'playing' && this.active.includes(p); }
  get restMs() { return 8000; }

  start(dealtIn, deck = shuffled()) {
    if (dealtIn.length < 2) throw new Error('Cần ít nhất 2 người');
    for (const p of this.players) Object.assign(p, this.blank());
    for (const p of dealtIn) p.cards = sorted(deck.splice(-13));
    Object.assign(this, { dealt: dealtIn, finished: [], quit: [], top: null, pile: null, mustPlay: null, chop: null, note: '', phase: 'playing' });
    this.seq++;

    const white = dealtIn.find(p => instantWin(p.cards));
    if (white) {
      this.phase = 'done';
      this.turn = null;
      this.winner = white;
      this.pile = { cards: white.cards, by: white };
      this.note = `${instantWin(white.cards)}, tới trắng`;
      white.place = 'Nhất';
      for (const p of dealtIn) if (p !== white) this.pay(p, white, 4);
      return;
    }
    this.turn = this.winner;
    if (!dealtIn.includes(this.winner)) {
      this.mustPlay = sorted(dealtIn.map(p => p.cards[0]))[0];
      this.turn = dealtIn.find(p => p.cards[0] === this.mustPlay);
    }
  }

  pay(from, to, stakes) {
    const chips = Math.min(stakes * STAKE, from.stack);
    from.stack -= chips;
    from.won -= chips;
    to.stack += chips;
    to.won += chips;
    return chips;
  }

  act(p, type, cards) {
    if (this.phase !== 'playing' || this.turn !== p) throw new Error('Chưa tới lượt bạn');
    if (type === 'pass') {
      if (!this.top) throw new Error('Bạn được ra bài, không bỏ lượt được');
      p.passed = true;
      p.passedOn = this.top;
      p.last = 'Bỏ lượt';
      return this.next(p.seat);
    }
    if (type !== 'play') throw new Error('Thao tác không hợp lệ');
    if (!Array.isArray(cards) || new Set(cards).size !== cards.length || !cards.every(c => p.cards.includes(c)))
      throw new Error('Bài không hợp lệ');
    const set = parse(cards);
    if (!set) throw new Error('Các lá này không thành bộ');
    if (this.mustPlay && !cards.includes(this.mustPlay)) throw new Error('Lượt đầu phải đánh kèm lá nhỏ nhất');
    if (this.top && !beats(set, this.top)) throw new Error('Bộ này không chặn được bài trên chiếu');
    if (p.passed && !(set.type === 'pairs' && set.n >= 8)) throw new Error('Đã bỏ lượt thì chỉ được chặt bằng 4 đôi thông');

    p.last = '';
    // Each chop on top of another adds up; whoever is chopped last pays for all of it.
    if (this.top && isBomb(set) && (isBomb(this.top) || isTwos(this.top))) {
      this.chop = { from: this.top.by, to: p, stakes: (this.chop?.stakes ?? 0) + worth(this.top) };
      p.last = 'Chặt!';
    }
    p.cards = p.cards.filter(c => !cards.includes(c));
    this.top = this.pile = { ...set, by: p };
    this.mustPlay = null;
    if (!p.cards.length) p.place = ['Nhất', 'Nhì', 'Ba'][this.finished.push(p) - 1];
    this.next(p.seat);
  }

  // Someone who passed may still come back with four pairs in a row, once per set on the mat.
  mayPlay(p) {
    if (p === this.top.by) return false;
    if (!p.passed) return true;
    const run = p.passedOn !== this.top && runOfPairs(p.cards, 4);
    return !!run && beats(run, this.top);
  }

  next(seat) {
    this.seq++;
    const active = this.active;
    if (active.length < 2) return this.settle();
    if (this.top) {
      const able = active.filter(p => this.mayPlay(p));
      if (able.length) { this.turn = this.after(seat, able); return; }
      this.payChop();
      seat = this.top.by.seat;
      this.turn = active.includes(this.top.by) ? this.top.by : this.after(seat, active);
      this.top = null;
      for (const p of this.players) Object.assign(p, { passed: false, passedOn: null, last: '' });
    } else this.turn = this.after(seat, active);
  }

  payChop() {
    if (!this.chop) return;
    const { from, to, stakes } = this.chop;
    this.note = `${to.name} chặt ${from.name}, ăn ${this.pay(from, to, stakes)} chip`;
    this.chop = null;
  }

  settle() {
    this.note = ''; // drop chops from earlier rounds
    this.payChop();
    this.phase = 'done';
    this.turn = null;
    const order = [...this.finished, ...this.active, ...this.quit], last = order.at(-1);
    order.forEach((p, i) => p.place = p === last ? 'Bét' : ['Nhất', 'Nhì', 'Ba'][i]);
    this.winner = order[0];
    const twos = twosWorth(last.cards);
    if (twos) this.note = [this.note, `${last.name} thối heo`].filter(Boolean).join('. ');
    this.pay(last, order[0], 2 + twos);
    if (order.length === 4) this.pay(order[2], order[1], 1);
  }

  // Leaving mid-hand counts as finishing last.
  remove(p) {
    if (this.phase !== 'playing' || !this.dealt.includes(p)) {
      this.players = this.players.filter(x => x !== p);
      return;
    }
    const wasActive = this.active.includes(p);
    p.left = true;
    if (!wasActive) return;
    this.quit.unshift(p);
    p.last = 'Rời bàn';
    if (p.cards.includes(this.mustPlay)) this.mustPlay = null;
    if (this.turn === p || this.active.length < 2) this.next(p.seat);
  }

  timeOut() {
    const p = this.turn;
    if (this.top) this.act(p, 'pass'); else this.act(p, 'play', [p.cards[0]]);
  }

  view(me) {
    return {
      stake: STAKE, note: this.note, open: !!this.top,
      pile: this.pile && { cards: this.pile.cards, by: this.pile.by.id },
      options: this.turn === me ? { canPass: !!this.top, mustPlay: this.mustPlay, onlyChop: me.passed } : null,
    };
  }
  viewPlayer(p, me) {
    // Once the hand is over everyone turns over what they were left with.
    return { count: p.cards.length, cards: p === me || this.phase === 'done' ? p.cards : null, place: p.place, dealt: this.dealt.includes(p), out: p.passed || p.left };
  }
}
