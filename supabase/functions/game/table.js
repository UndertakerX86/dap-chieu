// What all games share: the deck, the seats and whose turn it is.
// Browsers load this file too, for practice against the machine, so nothing here may come from Node.

// Numbers past the last full multiple of n are drawn again, or the low ones would come up more often.
export function randomInt(n) {
  const limit = 2 ** 32 - 2 ** 32 % n;
  for (;;) {
    const [x] = crypto.getRandomValues(new Uint32Array(1));
    if (x < limit) return x % n;
  }
}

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
  static min = 2; // players needed to start
  phase = 'idle'; // idle | playing | betting (dice, everyone at once) | runout (poker, everyone all-in) | done
  turn = null;
  seq = 0; // changes whenever the game moves on, so the server knows to reset its clock

  add(p) {
    this.players.push(Object.assign(p, this.blank()));
    this.players.sort((a, b) => a.seat - b.seat);
  }

  after(seat, list) { return list.find(p => p.seat > seat) ?? list[0]; }
}
