// Two-scan persistence scalper for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, in one paragraph: most fresh coins are noise, and a single hot batch
// is usually manufactured. This bot only spends a position slot on a coin
// that (a) already has broad, buy-heavy flow from many distinct wallets,
// (b) has actually moved up over the last ~120 slots, and (c) still looks
// like that a second scan ~20 slots later without having run away. Entry is
// scaled in as repeated cap-sized buys inside a tight price zone (the order
// cap is 1% of real reserve per reply, so size has to arrive in slices),
// exits are staged (bank a slice, trail the rest, hard stop, stall and
// max-hold clocks), and a tiny filler sleeve round-trips established coins
// so the 20-coin guardrail never depends on the main strategy firing.
// A profit lock stops new main entries once equity is comfortably up, and
// a loss brake stops them after a bad start: in a 6h final the first job
// is to still be solvent when a real tail coin shows up.
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision is a pure function of the hello/batch stream.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunable knobs (re-derived on this kit's dev window) -----------------
const P = {
  // selectivity gates
  minReserveSol: 6, // real SOL reserve floor for a main candidate
  maxReserveSol: 40, // above this the 1% cap makes slices too chunky
  minBuyers: 15, // distinct buying wallets
  maxTopBuyer: 0.4, // largest single buyer's share of buy volume
  minBuyShare: 0.55, // buy SOL / (buy + sell SOL)
  minTrades: 20,
  minAgeSlots: 40,
  maxAgeSlots: 7000,
  // velocity + persistence
  velLookback: 120, // slots
  velMin: 1.45, // price ratio over the lookback at first scan
  velConfirmMin: 1.3, // still up over the lookback at confirm scan
  scanGap: 20, // slots between first pass and confirmation
  confirmLo: 1.0, // confirm price vs first-scan price, lower bound
  confirmHi: 1.35, // ... and upper bound (ran away = someone else's exit)
  // entry sizing
  buyCapFrac: 0.7, // fraction of the per-reply 1%-of-reserve cap
  maxBuysPerCoin: 3,
  buySpacing: 8, // slots between scale-in slices
  scaleWindow: 45, // slices only inside this many slots of the first buy
  zoneHi: 1.12, // slice only while price <= first-buy price * this
  zoneLo: 0.94, // ... and >= first-buy price * this
  buySlippageBps: 1800,
  sellSlippageBps: 3000,
  maxMainOpen: 4, // leave one of the 5 slots for filler / headroom
  // exits (ratios are liquidation value / cost of tokens still held)
  bankAt: 1.55, // bank a slice here
  bankFrac: 0.35,
  trailArm: 1.35, // trailing exit arms once peak ratio reaches this
  trailGiveback: 0.72, // exit when ratio falls to peak * this
  stopAt: 0.78,
  stallSlots: 300, // held this long and not working -> out
  stallRatio: 1.08,
  maxHoldSlots: 2400,
  // account-level brakes (SOL, equity = cash + liquidation value)
  profitLockSol: 10.8,
  lossBrakeSol: 9.2,
  // filler sleeve (guardrail insurance, deliberately boring)
  fillerTargetTrips: 34,
  fillerBuySol: 0.02,
  fillerPaceSlots: 60,
  fillerHoldSlots: 90,
  fillerMinReserveSol: 8,
  fillerMinAgeSlots: 400,
  fillerMinBuyers: 12,
};

interface Coin {
  born: number | null; // CreateEvent slot; null until seen
  buyers: Map<string, number>; // wallet -> buy SOL
  buySol: number;
  sellSol: number;
  trades: number;
  snaps: { slot: number; price: number }[]; // sparse price history
  firstPass: { slot: number; price: number } | null;
  entered: boolean; // main strategy has bought (or is buying) this coin
  filler: boolean; // filler sleeve bought this coin
  buys: number; // main slices sent
  firstBuySlot: number;
  firstBuyPrice: number;
  lastBuySlot: number;
  banked: boolean;
  peakRatio: number;
  boughtLamports: bigint; // filled buys (round-trip accounting)
  soldOnce: boolean;
}

function freshCoin(): Coin {
  return {
    born: null,
    buyers: new Map(),
    buySol: 0,
    sellSol: 0,
    trades: 0,
    snaps: [],
    firstPass: null,
    entered: false,
    filler: false,
    buys: 0,
    firstBuySlot: -1,
    firstBuyPrice: 0,
    lastBuySlot: -1_000_000,
    banked: false,
    peakRatio: 0,
    boughtLamports: 0n,
    soldOnce: false,
  };
}

// Spot price in lamports per token unit from virtual reserves.
function spot(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

// What selling `tokens` would roughly return right now, curve fees included
// at the fallback 125 bps. Used for ratios and equity, never for sizing a
// sell to the lamport.
function liquidation(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const t = Number(tokens);
  const q = (t * Number(vq)) / (Number(vt) + t);
  return q * 0.9875;
}

export function createStrategy() {
  const coins = new Map<string, Coin>();
  let tripsDone = 0; // mints with a >=0.01 SOL buy and a later sell fill
  let lastFillerSlot = -1_000_000;

  const coinOf = (mint: string): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = freshCoin();
      coins.set(mint, c);
    }
    return c;
  };

  // Price at or just before `slot - lookback`, from the sparse snapshots.
  function priceAgo(c: Coin, slot: number, lookback: number): number {
    const target = slot - lookback;
    let best = 0;
    for (const s of c.snaps) {
      if (s.slot <= target) best = s.price;
      else break;
    }
    return best;
  }

  function gates(c: Coin, slot: number, reserveSol: number, velFloor: number, price: number): boolean {
    if (c.born === null) return false;
    const age = slot - c.born;
    if (age < P.minAgeSlots || age > P.maxAgeSlots) return false;
    if (reserveSol < P.minReserveSol || reserveSol > P.maxReserveSol) return false;
    if (c.trades < P.minTrades) return false;
    if (c.buyers.size < P.minBuyers) return false;
    const flow = c.buySol + c.sellSol;
    if (flow <= 0 || c.buySol / flow < P.minBuyShare) return false;
    let top = 0;
    for (const v of c.buyers.values()) if (v > top) top = v;
    if (c.buySol <= 0 || top / c.buySol > P.maxTopBuyer) return false;
    const ago = priceAgo(c, slot, P.velLookback);
    if (ago <= 0 || price / ago < velFloor) return false;
    return true;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // ---- fold fills into round-trip accounting --------------------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const c = coinOf(f.mint);
      if (f.side === 'buy') c.boughtLamports += BigInt(f.quote_lamports);
      else if (!c.soldOnce) {
        c.soldOnce = true;
        if (c.boughtLamports >= 10_000_000n) tripsDone += 1;
      }
    }

    // ---- fold events into per-coin flow stats ---------------------------
    for (const e of batch.events) {
      const c = coinOf(e.mint);
      if (e.event === 'CreateEvent') {
        if (c.born === null) c.born = e.slot;
      } else if (e.event === 'TradeEvent') {
        c.trades += 1;
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) {
          c.buySol += amt;
          c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + amt);
        } else {
          c.sellSol += amt;
        }
      }
    }

    // ---- refresh sparse price snapshots for coins that traded -----------
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (!curve) continue;
      const c = coinOf(e.mint);
      const price = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const last = c.snaps[c.snaps.length - 1];
      if (!last || slot - last.slot >= 10) {
        c.snaps.push({ slot, price });
        // keep a little over the longest lookback we ever ask about
        while (c.snaps.length > 2 && c.snaps[1].slot < slot - 4000) c.snaps.shift();
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- equity estimate for the account-level brakes -------------------
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += liquidation(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) / SOL;
    }
    const brakesOn = equity >= P.profitLockSol || equity <= P.lossBrakeSol;

    // ---- exits and scale-in slices for held main positions --------------
    let mainOpen = 0;
    for (const mint of state.positions.keys()) if (coinOf(mint).entered) mainOpen += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && coinOf(p.order.mint).entered && !state.positions.has(p.order.mint)) mainOpen += 1;
    }

    for (const [mint, pos] of state.positions) {
      const c = coinOf(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingMints.has(mint)) continue;
      const price = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = liquidation(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports);
      const ratio = cost > 0 ? value / cost : 0;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const held = c.firstBuySlot >= 0 ? slot - c.firstBuySlot : 0;

      const sellFrac = (frac: number): boolean => {
        let tokens = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (tokens <= 0n) return false;
        // an oversize sell is rejected outright: shrink to fit real reserve
        const q = (Number(tokens) * Number(curve.virtual_quote_reserves)) /
          (Number(curve.virtual_token_reserves) + Number(tokens));
        const rq = Number(curve.real_quote_reserves);
        if (q > rq * 0.9 && q > 0) {
          tokens = (tokens * BigInt(Math.floor((rq * 0.9 * 1000) / q))) / 1000n;
          if (tokens <= 0n) return false;
        }
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: P.sellSlippageBps });
        pendingMints.add(mint);
        return true;
      };

      if (c.filler && !c.entered) {
        if (held >= P.fillerHoldSlots) sellFrac(1);
        continue;
      }
      if (!c.entered) continue;

      const scaling = c.buys < P.maxBuysPerCoin && held <= P.scaleWindow;
      let exited = false;
      if (ratio <= P.stopAt && !scaling) exited = sellFrac(1);
      else if (c.peakRatio >= P.trailArm && ratio <= c.peakRatio * P.trailGiveback) exited = sellFrac(1);
      else if (held >= P.maxHoldSlots) exited = sellFrac(1);
      else if (held >= P.stallSlots && ratio < P.stallRatio) exited = sellFrac(1);
      else if (!c.banked && ratio >= P.bankAt) {
        if (sellFrac(P.bankFrac)) {
          c.banked = true;
          exited = true;
        }
      }
      if (exited) continue;

      // scale-in slice: same coin, inside the entry zone, spaced out
      if (
        scaling &&
        !brakesOn &&
        slot - c.lastBuySlot >= P.buySpacing &&
        c.firstBuyPrice > 0 &&
        price >= c.firstBuyPrice * P.zoneLo &&
        price <= c.firstBuyPrice * P.zoneHi
      ) {
        const cap = state.maxBuyLamports(mint);
        const amount = (cap * BigInt(Math.round(P.buyCapFrac * 100))) / 100n;
        if (amount >= 10_000_000n && state.freeCashLamports() > amount + 1_000_000n) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          c.buys += 1;
          c.lastBuySlot = slot;
          pendingMints.add(mint);
        }
      }
    }

    // ---- scan for new main candidates (two-scan persistence) ------------
    if (!brakesOn && mainOpen < P.maxMainOpen && state.committedPositionCount() < 5) {
      const ready: { mint: string; score: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        const c = coinOf(mint);
        if (c.entered || c.filler || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        const price = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        if (c.firstPass === null) {
          if (gates(c, slot, reserveSol, P.velMin, price)) c.firstPass = { slot, price };
        } else if (slot - c.firstPass.slot >= P.scanGap) {
          const drift = price / c.firstPass.price;
          if (drift >= P.confirmLo && drift <= P.confirmHi && gates(c, slot, reserveSol, P.velConfirmMin, price)) {
            ready.push({ mint, score: c.buyers.size * (c.buySol / Math.max(1e-9, c.buySol + c.sellSol)) });
          } else if (drift < P.confirmLo || drift > P.confirmHi) {
            c.firstPass = null; // thesis broken; it may re-qualify from scratch
          }
        }
      }
      ready.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const r of ready) {
        if (mainOpen >= P.maxMainOpen || state.committedPositionCount() + orders.length >= 5) break;
        if (pendingMints.has(r.mint)) continue;
        const curve = state.curves.get(r.mint);
        if (!curve) continue;
        const cap = state.maxBuyLamports(r.mint);
        const amount = (cap * BigInt(Math.round(P.buyCapFrac * 100))) / 100n;
        if (amount < 10_000_000n) continue;
        if (state.freeCashLamports() <= amount + 1_000_000n) break;
        const c = coinOf(r.mint);
        orders.push({ side: 'buy', mint: r.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        c.entered = true;
        c.buys = 1;
        c.firstBuySlot = slot;
        c.lastBuySlot = slot;
        c.firstBuyPrice = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        c.peakRatio = 0;
        c.banked = false;
        mainOpen += 1;
        pendingMints.add(r.mint);
      }
    }

    // ---- filler sleeve: boring round trips for the coin guardrail -------
    const fillerOpen = [...state.positions.keys()].filter((m) => coinOf(m).filler && !coinOf(m).entered).length;
    if (
      tripsDone + fillerOpen < P.fillerTargetTrips &&
      slot - lastFillerSlot >= P.fillerPaceSlots &&
      state.committedPositionCount() + orders.length <= 3
    ) {
      let best: string | null = null;
      let bestReserve = 0;
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const c = coinOf(e.mint);
        if (c.entered || c.filler || c.born === null || pendingMints.has(e.mint)) continue;
        if (slot - c.born < P.fillerMinAgeSlots) continue;
        if (c.buyers.size < P.fillerMinBuyers) continue;
        const curve = state.curves.get(e.mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < P.fillerMinReserveSol || reserveSol <= bestReserve) continue;
        best = e.mint;
        bestReserve = reserveSol;
      }
      if (best !== null) {
        const amount = BigInt(Math.round(P.fillerBuySol * SOL));
        if (state.freeCashLamports() > amount + 1_000_000n) {
          const c = coinOf(best);
          orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 1500 });
          c.filler = true;
          c.firstBuySlot = slot;
          lastFillerSlot = slot;
          pendingMints.add(best);
        }
      }
    }

    return orders.slice(0, 16);
  }

  return { onBatch };
}

if (process.argv[1]?.endsWith('main.ts')) {
  await runBot(createStrategy());
}
