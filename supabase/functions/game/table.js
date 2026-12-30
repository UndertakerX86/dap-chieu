// What both games share: the deck, the seats and whose turn it is.
import { randomInt } from 'node:crypto';

export function shuffled() {
  const deck = [...'23456789TJQKA'].flatMap(r => [...'shdc'].map(s => r + s));
  for (let i = deck.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export class Table {
  players = []; // always sorted by seat
  phase = 'idle'; // idle | playing | runout (poker, everyone all-in) | done
  turn = null;
  seq = 0; // changes whenever the game moves on, so the server knows to reset its clock

  add(p) {
    this.players.push(Object.assign(p, this.blank()));
    this.players.sort((a, b) => a.seat - b.seat);
  }

  after(seat, list) { return list.find(p => p.seat > seat) ?? list[0]; }
}
