// Moving-average crossover on Kraken hourly candles, with fees and slippage.
// Run: npm run build && node examples/backtest-sma-cross.mjs
import { backtest, KrakenProvider, SMA } from 'tickwire';

const kraken = new KrakenProvider();
const candles = (await kraken.getCandles('BTC/USD', '1h', { limit: 720 })).filter((c) => c.closed);

const fast = new SMA(10);
const slow = new SMA(40);

const result = backtest({
  candles,
  initialCash: 10_000,
  feeRate: 0.0026, // pick the fee of your own account tier
  slippage: 0.0005,
  strategy: (ctx) => {
    const f = fast.next(ctx.candle.close);
    const s = slow.next(ctx.candle.close);
    if (f === undefined || s === undefined) return;
    if (f > s && ctx.position === 0) ctx.buy();
    if (f < s && ctx.position > 0) ctx.sell();
  },
});

const m = result.metrics;
const pct = (x) => `${(x * 100).toFixed(2)} %`;
console.log(`return ${pct(m.totalReturn)}, max drawdown ${pct(m.maxDrawdown)}, Sharpe ${m.sharpe.toFixed(2)}`);
console.log(`${m.trades} trades, win rate ${pct(m.winRate)}, fees ${m.totalFees.toFixed(2)}`);
