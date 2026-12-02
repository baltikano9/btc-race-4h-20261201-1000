// main.ts: the agent-fun/bars-replay/v1 loop for "Drift Core + Opening Sleeve".
// stdin: one hello, then one batch per minute, then done. stdout: exactly one reply per batch, echoing its
// seq. Orders decided on a bar fill at the next bar's open. No clock, no env, no files outside /bot.

import { createInterface } from 'node:readline';
import { DriftCore } from './strategy.ts';
import type { FillEvent, Intent } from './strategy.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 200;
const MAX_ORDERS = 16;

interface Hello { caps: { max_orders_per_bar: number }; capital: { quote_scale: number }; symbols: { symbol: string; price_scale: number; qty_scale: number }[] }
interface Bar { symbol: string; c: string }
interface Fill { client_id: string; symbol: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; qty: string }
interface Batch { seq: number; bars: Bar[]; fills: Fill[]; account: { cash_quote_units: string; equity_quote_units: string; positions: { symbol: string; qty: string }[] } }

let hello: Hello | null = null;
let core: DriftCore | null = null;
let barIndex = 0; // counts batches from 0: the first batch after hello is bar 0

function reply(seq: number, orders: object[]): void {
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
}

function toOrder(i: Intent): object {
  if (i.kind === 'buy') {
    return { side: 'buy', client_id: i.clientId, symbol: SYMBOL, notional_quote_units: i.notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  return { side: 'sell', client_id: i.clientId, symbol: SYMBOL, qty: i.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function onBatch(b: Batch, bar: number): object[] {
  const h = hello!;
  if (core === null) {
    const sym = h.symbols.find((x) => x.symbol === SYMBOL)!;
    core = new DriftCore({ quoteScale: h.capital.quote_scale, priceScale: sym.price_scale, qtyScale: sym.qty_scale });
  }
  const px = b.bars.find((x) => x.symbol === SYMBOL);
  const pos = b.account.positions.find((p) => p.symbol === SYMBOL);
  const fills: FillEvent[] = b.fills
    .filter((f) => f.symbol === SYMBOL)
    .map((f) => ({ clientId: f.client_id, side: f.side, filled: f.status === 'filled', qty: BigInt(f.qty) }));

  const intent = core.step({
    bar,
    close: px ? BigInt(px.c) : null,
    cash: BigInt(b.account.cash_quote_units),
    equity: BigInt(b.account.equity_quote_units),
    positionQty: pos ? BigInt(pos.qty) : 0n,
    fills,
  });
  if (intent === null) return [];
  // The strategy already holds orders back on minutes with no bar (no_bar rejects them).
  const cap = Math.min(MAX_ORDERS, h.caps.max_orders_per_bar);
  if (cap < 1) return [];
  return [toOrder(intent)]; // one order per reply, never above the cap
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
  } else if (msg.type === 'batch') {
    // Every batch gets exactly one reply echoing its seq, even if the strategy trips on odd data.
    let orders: object[] = [];
    try {
      orders = onBatch(msg as Batch, barIndex);
    } catch (err) {
      console.error(`batch ${msg.seq}: ${String(err)}`);
    }
    barIndex++;
    reply(msg.seq, orders);
  } else if (msg.type === 'done') {
    break;
  }
}
lines.close();
process.stdin.destroy();
