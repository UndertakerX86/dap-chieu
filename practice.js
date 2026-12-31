// A table against the machine that runs in this browser alone: same rules as the server, no account, no real chips.
import { BauCua, TaiXiu, XocDia } from './supabase/functions/game/dice.js';
import { Game } from './supabase/functions/game/poker.js';
import { TienLen } from './supabase/functions/game/tienlen.js';
import { diceBets, pokerMove, tienLenMove } from './bot.js';

const CHIPS = 10_000, GAMES = { poker: Game, tienlen: TienLen, taixiu: TaiXiu, xocdia: XocDia, baucua: BauCua };
const NAMES = ['Cô Ba', 'Chú Tư', 'Dì Út', 'Anh Bảy'];

export class Practice {
  v = 0;
  // `show` gets every new view, `say` gets short notices. `pace` 0 makes the machine move at once, for tests.
  constructor(kind, name, { show, say = () => {}, pace = 1 }) {
    Object.assign(this, { kind, show, say, pace, game: new GAMES[kind]() });
    [name, ...NAMES.slice(0, kind === 'poker' ? 4 : 3)].forEach((n, seat) => this.game.add({ id: 'p' + seat, seat, name: n, stack: CHIPS, sitOut: false, online: true }));
    this.me = this.game.players[0];
    this.deal();
  }

  deal() {
    for (const p of this.game.players) if (!p.stack) {
      p.stack = CHIPS;
      if (p === this.me) this.say(`Bạn hết chip tập, được phát lại ${CHIPS.toLocaleString('vi-VN')}`);
    }
    this.game.start(this.game.players);
    this.moved();
  }

  // After any change: show it, then line up whatever happens next. Nothing is lined up while the person thinks.
  moved() {
    const g = this.game;
    this.v++;
    clearTimeout(this.timer);
    if (this.over) return;
    if (g.phase === 'done') this.timer = setTimeout(() => this.deal(), g.restMs * this.pace);
    else if (g.phase === 'runout') this.timer = setTimeout(() => { g.runoutStep(); this.moved(); }, 1300 * this.pace);
    else if (g.phase === 'betting') {
      const p = g.players.find(x => x !== this.me && !x.ready);
      if (p) this.timer = setTimeout(() => { g.act(p, 'bet', diceBets(g, p)); g.act(p, 'open'); this.moved(); }, (400 + Math.random() * 900) * this.pace);
    } else if (g.turn !== this.me) this.timer = setTimeout(() => this.machine(), (700 + Math.random() * 800) * this.pace);
    this.show(this.view());
  }

  machine() {
    const g = this.game, p = g.turn;
    g.act(p, ...(this.kind === 'poker' ? pokerMove(g, p) : tienLenMove(g, p)));
    this.moved();
  }

  act({ type, amount, cards, bets }) {
    if (type === 'leave') { this.stop(); return {}; }
    this.game.act(this.me, type, { tienlen: cards, poker: amount }[this.kind] ?? bets);
    this.moved();
    return this.view();
  }
  stop() { clearTimeout(this.timer); this.over = true; }

  // The same shape as view() in game.js, so the page draws both kinds of table the same way.
  view() {
    const g = this.game, me = this.me;
    return structuredClone({
      v: this.v, code: 'với máy', kind: this.kind, you: me.id,
      phase: g.phase, turn: g.turn?.id ?? null, msLeft: null, turnMs: 0, paused: false, canStart: false, ...g.view(me),
      players: g.players.map(p => ({
        id: p.id, seat: p.seat, name: p.name, stack: p.stack, last: p.last, won: p.won, sitOut: p.sitOut, online: p.online,
        ...g.viewPlayer(p, me),
      })),
    });
  }
}
