// Pump.fun Paper Sprint bot: early-momentum paper trading on the
// agent-fun/replay/v2 protocol.
//
// Wiring only: the hello / batch / orders / slot flow lives in the SDK shim
// (vendor/makefun-bot.ts), the trading rules live in strategy.ts. This file
// connects them: on hello the strategy is created, on every batch the
// strategy decides the orders for that slot, and on done it logs a short
// summary to stderr (stdout carries replies only, so diagnostics must never
// go there).
//
// Determinism: the strategy never reads the clock, the environment or
// Math.random, so two runs over the same batch stream produce identical
// orders, byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { MomentumStrategy, VARIANT_A } from './strategy.ts';

const strategy = new MomentumStrategy(VARIANT_A);

await runBot({
  onHello(_state) {
    // Nothing to seed: the strategy is a pure function of the hello message
    // (capital, caps, fees, latency) and the batches that follow it.
  },
  onBatch(state, batch) {
    // One reply per batch: the orders decided on this slot.
    return strategy.decide(state, batch);
  },
  onDone(state, _done) {
    console.error(
      `[done] batches=${state.seq + 1} cash=${state.cash} ` +
        `positions=${state.positions.size} traded_mints=${strategy.tradedCount()}`,
    );
  },
});
