// strategy.ts: "Drift Core + Opening Sleeve".
// Pure decision logic for the agent-fun/bars-replay/v1 protocol: one batch worth of facts in (a Snapshot),
// at most one order intent out. Every decision is a function of the bar index and the closes seen so far,
// so there is no clock, no environment and no randomness, and two executions give identical orders.
//
//  - Core:   buy $860 of cbBTC on bar 0 (retry on bars 1..5 if the order is rejected) and hold it to the end.
//  - Sleeve: a separate $120 flip. Buy on bars 10, 30, ..., 230; sell the whole sleeve on bars 20, 40, ..., 240.
//            It exists to reach the race window's 20-trade guardrail; the core quantity is never sold by it.
//  - Guard:  if equity falls more than 20% under its peak, sell everything and halt for the rest of the window.

export const PARAMS = {
  coreUsdc: 860n,
  sleeveUsdc: 120n,
  coreRetryLastBar: 5,
  sleeveFirstBuyBar: 10,
  sleeveLastBar: 240, // after this bar the sleeve stops trading and only the core remains
  sleevePeriod: 20, // buy at bar % 20 == 10, sell at bar % 20 == 0
  ddLimitNum: 8n, // halt when equity < peak * 8 / 10, i.e. more than 20% under the peak
  ddLimitDen: 10n,
  minNotionalUsdc: 100n, // protocol minimum for a buy, and for a sell that leaves a position open
  maxSlippageBps: 200,
} as const;

export interface Scales {
  quoteScale: number;
  priceScale: number;
  qtyScale: number;
}

/** One entry of a batch's `fills` array, reduced to what the strategy needs. */
export interface FillEvent {
  clientId: string;
  side: 'buy' | 'sell';
  filled: boolean;
  qty: bigint;
}

export interface Snapshot {
  /** Batch counter, 0 for the first batch after hello. */
  bar: number;
  /** Latest close in price units, or null when the symbol had no bar this minute. */
  close: bigint | null;
  cash: bigint;
  equity: bigint;
  /** Whole position quantity in qty units (0n when flat). */
  positionQty: bigint;
  /** Results of the orders sent on the previous batch. */
  fills: FillEvent[];
}

export type Intent =
  | { kind: 'buy'; clientId: string; notional: bigint }
  | { kind: 'sell'; clientId: string; qty: bigint };

export class DriftCore {
  readonly #unit: bigint; // quote units per 1 USDC
  readonly #scales: Scales;
  #coreQty = 0n;
  #sleeveQty = 0n;
  #coreDone = false;
  #coreRetry = false; // last core buy was rejected: resend while the retry window is open
  #coreSent = false;
  #peak = 0n;
  #halted = false;

  constructor(scales: Scales) {
    this.#scales = scales;
    this.#unit = 10n ** BigInt(scales.quoteScale);
  }

  get coreQty(): bigint {
    return this.#coreQty;
  }
  get sleeveQty(): bigint {
    return this.#sleeveQty;
  }
  get halted(): boolean {
    return this.#halted;
  }

  /** Value of a quantity at a price, in quote units (integer, rounded down). */
  value(qty: bigint, close: bigint): bigint {
    const { quoteScale, priceScale, qtyScale } = this.#scales;
    return (qty * close * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
  }

  step(s: Snapshot): Intent | null {
    this.#applyFills(s.fills);

    // Drawdown guard: track the peak of equity at the latest close, trip once, never come back.
    if (s.equity > this.#peak) this.#peak = s.equity;
    if (!this.#halted && s.equity * PARAMS.ddLimitDen < this.#peak * PARAMS.ddLimitNum) this.#halted = true;
    // A minute with no bar cannot take an order (no_bar), so decide nothing and try again on the next bar.
    if (s.close === null) return null;
    if (this.#halted) {
      // Flatten everything; if the sell is rejected the position is still open next bar, so ask again.
      return s.positionQty > 0n ? { kind: 'sell', clientId: `g${s.bar}`, qty: s.positionQty } : null;
    }

    return this.#core(s) ?? this.#sleeve(s);
  }

  #applyFills(fills: FillEvent[]): void {
    for (const f of fills) {
      const tag = f.clientId[0];
      if (tag === 'c' && f.side === 'buy') {
        if (f.filled) {
          this.#coreQty += f.qty;
          this.#coreDone = true;
          this.#coreRetry = false;
        } else {
          this.#coreRetry = true;
        }
      } else if (tag === 'b' && f.side === 'buy' && f.filled) {
        this.#sleeveQty += f.qty;
      } else if (tag === 's' && f.side === 'sell' && f.filled) {
        this.#sleeveQty = f.qty >= this.#sleeveQty ? 0n : this.#sleeveQty - f.qty;
      }
    }
  }

  #core(s: Snapshot): Intent | null {
    if (this.#coreDone) return null;
    // Bar 0 sends the buy; bars 1..5 resend it only if it was rejected (or never went out for lack of a bar).
    const first = s.bar === 0;
    const retry = s.bar >= 1 && s.bar <= PARAMS.coreRetryLastBar && (this.#coreRetry || !this.#coreSent);
    if (!first && !retry) return null;
    const notional = PARAMS.coreUsdc * this.#unit;
    if (s.cash < notional) return null;
    this.#coreRetry = false;
    this.#coreSent = true;
    return { kind: 'buy', clientId: `c${s.bar}`, notional };
  }

  #sleeve(s: Snapshot): Intent | null {
    if (s.close === null || s.bar < PARAMS.sleeveFirstBuyBar || s.bar > PARAMS.sleeveLastBar) return null;
    const phase = s.bar % PARAMS.sleevePeriod;
    if (phase === PARAMS.sleeveFirstBuyBar % PARAMS.sleevePeriod) {
      const notional = PARAMS.sleeveUsdc * this.#unit;
      if (this.#sleeveQty > 0n || s.cash < notional) return null; // only ever one sleeve lot, and keep the reserve
      return { kind: 'buy', clientId: `b${s.bar}`, notional };
    }
    if (phase === 0 && this.#sleeveQty > 0n) {
      // The sleeve can never exceed what the account holds, and never touches the core's share of it.
      const qty = this.#sleeveQty < s.positionQty ? this.#sleeveQty : s.positionQty;
      if (qty === 0n) return null;
      // A sell that leaves the core open must be worth the minimum notional; otherwise carry the lot to the next sell bar.
      if (this.value(qty, s.close) < PARAMS.minNotionalUsdc * this.#unit && qty < s.positionQty) return null;
      return { kind: 'sell', clientId: `s${s.bar}`, qty };
    }
    return null;
  }
}
