// Settled-launch rider for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, in one line: buy a coin a few slots after its launch, once the
// opening frenzy has settled, and only when the creator did NOT load up in
// the create slot. A creator who buys big in the create slot usually dumps
// on followers; a small creator buy means the launch was not pre-loaded.
//
// Entry (all measured on the dev window, one knob at a time, keeping only
// flat multi-key-robust regions): age 2-10 slots after CreateEvent, real
// reserve at least 1 SOL, creator's create-slot buy at most 1.5 SOL, no
// creator sell before entry, no single non-creator buyer over 80% of buy
// SOL. Stake is cap-sized (at most 1% of the real reserve, up to 0.5 SOL),
// so every buy is at least 0.01 SOL and counts toward the 20-coin bar,
// while the 105k-lamport tx fee stays a small share of each order.
//
// Exits: a small take-profit with a wide stop and a 40-slot hold cap wins
// because losers often recover inside 40 slots while winners pay quickly;
// a trailing stop (arm +5%, trail 10%) catches the ones that pop right
// after entry and then fade.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O. Iteration is over insertion-ordered maps fed by
// the batch stream, so two runs on the same data produce identical orders.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface LaunchTape {
  created: number | null;
  creator: string | null;
  /** Creator's own buys in the create slot, SOL. */
  devBuySol: number;
  devSold: boolean;
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
  /** Non-creator buy SOL per wallet, since creation. */
  buyerSol: Map<string, number>;
}

interface OpenPosition {
  openedSlot: number;
  bestValueSol: number;
}

const tapes = new Map<Pubkey, LaunchTape>();
const open = new Map<Pubkey, OpenPosition>();

function tapeOf(mint: Pubkey): LaunchTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, creator: null, devBuySol: 0, devSold: false, lastTradeSlot: -1, entries: 0, lastExitSlot: -1e12, buyerSol: new Map() };
    tapes.set(mint, t);
  }
  return t;
}

/** Liquidation value of the held tokens, curve + tx fees deducted, in SOL. */
function liquidate(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt + t <= 0) return 0;
  const raw = (t * vq) / (vt + t) / LAMPORTS;
  return raw * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.user;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.lastTradeSlot = e.slot;
        traded.add(e.mint);
        if (e.is_buy) {
          if (t.creator !== null && e.user === t.creator && t.created !== null && e.slot === t.created) {
            t.devBuySol += sol;
          } else if (t.creator === null || e.user !== t.creator) {
            t.buyerSol.set(e.user, (t.buyerSol.get(e.user) ?? 0) + sol);
          }
        } else if (t.creator !== null && e.user === t.creator) {
          t.devSold = true;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const sellPending = new Set<Pubkey>();
    const buyPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
      else buyPending.add(po.order.mint);
    }

    // Exits first, in first-held order (deterministic).
    for (const [mint, pos] of open) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined) {
        if (!sellPending.has(mint) && !buyPending.has(mint)) {
          open.delete(mint);
          tapeOf(mint).lastExitSlot = now;
        }
        continue;
      }
      if (curve === undefined || curve.complete || sellPending.has(mint)) continue;
      const value = liquidate(state, mint, holding.token_amount);
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      if (value > pos.bestValueSol) pos.bestValueSol = value;
      const tape = tapeOf(mint);
      let exit = false;
      if (value <= cost * (1 - 0.2)) exit = true;
      else if (value >= cost * (1 + 0.12)) exit = true;
      else if (pos.bestValueSol >= cost * (1 + 0.05) && value <= pos.bestValueSol * (1 - 0.1)) exit = true;
      else if (now - pos.openedSlot > 40) exit = true;
      else if (now - tape.lastTradeSlot > 600) exit = true;
      if (!exit) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
    }

    // Entries on coins that traded this batch.
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (open.has(mint) || buyPending.has(mint) || sellPending.has(mint)) continue;
      const t = tapeOf(mint);
      if (t.entries >= 1 || now - t.lastExitSlot < 300) continue;
      if (t.created === null) continue;
      const age = now - t.created;
      if (age < 2 || age > 10) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rqSol < 1 || rqSol > 1000) continue;
      if (t.devSold) continue;
      if (t.devBuySol < 0 || t.devBuySol > 1.5) continue;
      if (t.buyerSol.size < 0) continue;
      let buySol = 0;
      let top = 0;
      for (const v of t.buyerSol.values()) {
        buySol += v;
        if (v > top) top = v;
      }
      if (buySol > 0 && top > 0.8 * buySol) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(0.5, capSol, freeSol - txSol);
      if (amount < 0.005) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 10000 });
      freeSol -= amount + txSol;
      open.set(mint, { openedSlot: now, bestValueSol: 0 });
      t.entries++;
      slotsLeft--;
    }
    return orders;
  },
});
