// Tài Xỉu, Xóc Đĩa and Bầu Cua: everyone bets at once against the house, then the bowl is opened.
// Nothing is thrown before the betting ends, so there is no result to leak. No network, no timers: server.js drives this.
import { Table, randomInt } from './table.js';

const IDLE_ROUNDS = 3, KEPT = 20;
const count = (dice, face) => dice.filter(d => d === face).length;
const sum = dice => dice.reduce((s, d) => s + d, 0);
const BEASTS = ['Bầu', 'Cua', 'Tôm', 'Cá', 'Gà', 'Nai'];

class Dice extends Table {
  static seats = 8;
  static min = 1; // the house is always there to play against
  dice = [];
  history = []; // earlier throws, oldest first
  note = '';

  get rules() { return this.constructor.rules; }
  blank() { return { bets: {}, bet: 0, won: 0, last: '', ready: false }; }
  get betMs() { return 20_000; }
  get restMs() { return 8000; }

  start(dealtIn) {
    if (!dealtIn.length) throw new Error('Chưa có ai đặt cược');
    for (const p of this.players) Object.assign(p, this.blank());
    Object.assign(this, { dice: [], note: '', phase: 'betting' });
    this.seq++;
  }

  act(p, type, bets) {
    if (this.phase !== 'betting') throw new Error('Đã hết giờ đặt cược');
    if (type === 'open') {
      p.ready = true;
      p.last = 'Chờ mở bát';
      // Whoever is away does not hold up the rest.
      if (this.players.every(x => x.ready || x.sitOut || !x.online)) this.roll();
      return;
    }
    if (type !== 'bet') throw new Error('Thao tác không hợp lệ');
    // A bet is always the whole layout, so sending one twice changes nothing.
    const placed = Object.entries(Object(bets)).filter(([, n]) => n !== 0);
    if (!placed.every(([door, n]) => Object.hasOwn(this.rules.doors, door) && Number.isSafeInteger(n) && n > 0)) throw new Error('Cược không hợp lệ');
    const total = placed.reduce((s, [, n]) => s + n, 0);
    if (total > p.stack + p.bet) throw new Error('Bạn không đủ chip');
    p.stack += p.bet - total;
    Object.assign(p, { bets: Object.fromEntries(placed), bet: total, last: '', ready: false });
  }

  roll(dice = Array.from({ length: this.rules.dice }, () => this.rules.low + randomInt(this.rules.faces))) {
    this.dice = dice;
    this.history = [...this.history, dice].slice(-KEPT);
    this.note = this.rules.say(dice);
    this.phase = 'done';
    this.seq++;
    for (const p of this.players) {
      let back = 0;
      for (const [door, n] of Object.entries(p.bets)) {
        const odds = this.rules.wins(dice, door);
        if (odds) back += n * (odds + 1);
      }
      p.stack += back;
      p.won = back - p.bet;
      p.last = p.bet && !p.won ? 'Hòa' : '';
      // A page left open should not keep the table throwing all night.
      p.idle = p.bet || p.ready ? 0 : (p.idle ?? 0) + 1;
      if (p.idle >= IDLE_ROUNDS) { p.sitOut = true; p.idle = 0; }
    }
  }

  // Nothing has been thrown yet, so leaving takes the bet back.
  remove(p) {
    if (this.phase === 'betting') { p.stack += p.bet; p.bet = 0; p.bets = {}; }
    this.players = this.players.filter(x => x !== p);
  }

  view(me) {
    const open = this.phase === 'done';
    return {
      dice: this.dice, history: this.history, note: this.note, bets: me.bets, ready: me.ready, options: null,
      doors: Object.entries(this.rules.doors).map(([id, [name, about]]) => ({
        id, name, about, total: this.players.reduce((s, p) => s + (p.bets[id] ?? 0), 0), people: this.players.filter(p => p.bets[id]).length,
        hit: open && this.rules.wins(this.dice, id) > 0,
      })),
    };
  }
  viewPlayer(p) { return { bet: p.bet, dealt: this.phase !== 'idle', out: false }; }
}

// wins() gives the odds a door pays, 0 when it loses.
export class TaiXiu extends Dice {
  static rules = {
    dice: 3, low: 1, faces: 6,
    doors: { tai: ['Tài', '11 đến 17, 1 ăn 1'], bao: ['Bão', 'Ba con giống nhau, 1 ăn 30'], xiu: ['Xỉu', '4 đến 10, 1 ăn 1'] },
    wins(dice, door) {
      if (count(dice, dice[0]) === 3) return door === 'bao' ? 30 : 0; // three of a kind beats both sides
      return door === (sum(dice) > 10 ? 'tai' : 'xiu') ? 1 : 0;
    },
    say: dice => count(dice, dice[0]) === 3 ? `Bão ${dice[0]}` : `${sum(dice)} điểm, ${sum(dice) > 10 ? 'Tài' : 'Xỉu'}`,
  };
}

// Four coins, 1 is the red side. Every door pays exactly what it is worth: the house has no edge here.
export class XocDia extends Dice {
  static rules = {
    dice: 4, low: 0, faces: 2,
    doors: {
      chan: ['Chẵn', '1 ăn 1'], le: ['Lẻ', '1 ăn 1'],
      do4: ['4 đỏ', '1 ăn 15'], do3: ['3 đỏ', '1 ăn 3'], trang3: ['3 trắng', '1 ăn 3'], trang4: ['4 trắng', '1 ăn 15'],
    },
    wins: (dice, door) => ({ chan: [1, 0, 1, 0, 1], le: [0, 1, 0, 1, 0], do4: [0, 0, 0, 0, 15], do3: [0, 0, 0, 3, 0], trang3: [0, 3, 0, 0, 0], trang4: [15, 0, 0, 0, 0] })[door][sum(dice)],
    say: dice => `${[sum(dice) && `${sum(dice)} đỏ`, sum(dice) < 4 && `${4 - sum(dice)} trắng`].filter(Boolean).join(' ')}, ${sum(dice) % 2 ? 'Lẻ' : 'Chẵn'}`,
  };
}

export class BauCua extends Dice {
  static rules = {
    dice: 3, low: 0, faces: 6,
    doors: Object.fromEntries(BEASTS.map((name, i) => [i, [name, 'Mỗi con 1 ăn 1']])),
    wins: (dice, door) => count(dice, +door),
    say: dice => dice.map(d => BEASTS[d]).join(', '),
  };
}
