[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xyzar29/pumpfun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xyzar29/pumpfun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun Paper Sprint Bot

A deterministic paper-trading bot for make.fun's
[Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
bounty. It trades pump.fun bonding-curve tokens on a replay of real Solana
chain data (protocol `agent-fun/replay/v2`), starting from 10 SOL of paper
capital, at most 5 open positions, no shorts or leverage.

## Strategy: early momentum, quick exits

Most new pump.fun coins spike briefly and then bleed out — in the kit's dev
window only ~9% of coins with 5+ trades end above their first price, while
the median coin's peak is ~34% above its start. So the edge is to buy early
while buy pressure still dominates, and to leave quickly:

- **Entry:** a mint with 5–12 trades, price up ≥ 10% from its *first
  trade's* price, still rising over its last 7 trades, buys ≥ 60% of its
  traded SOL, and ≥ 10 SOL of buy volume. Strongest gain first; a mint is
  traded once.
- **Sizing:** each position is built toward 0.25 SOL in tranches, each tranche
  capped at 100 bps of the mint's real SOL reserve (the harness cap). Tranches
  stack only within 2 further trades / 300 slots of entry and within +8% of
  the entry price — at the entry price, never chasing a pump.
- **Exits:** take-profit +15%, stop-loss −6%, trailing exit (arms at +15%
  peak, sells on a 10-point pullback from the peak), and a hard exit 15
  trades after entry. A pending sell is never duplicated.
- **Rotation:** at most 5 open positions; selling frees a slot for the next
  early mover, which keeps the bot spread across 20+ distinct coins.

## Determinism

Every decision is a pure function of the `hello` message and the `batch`
stream (slot, events, marks, fills, account) plus the constants in
`strategy.ts`. No clock, no environment, no `Math.random` — two runs over
the same replay produce identical orders.

## Files

- `main.ts` — wiring: `runBot` with `onHello` / `onBatch` / `onDone`.
- `strategy.ts` — the momentum strategy (`MomentumStrategy`, variants A/B).
- `vendor/makefun-bot.ts` — the kit's protocol shim (copied verbatim).

## Run

```sh
node main.ts   # the grader runs exactly this, on Node 22, no network
```

## License

MIT — see [LICENSE](LICENSE).
