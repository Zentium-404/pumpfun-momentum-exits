[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Zentium-404/pumpfun-momentum-exits/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Zentium-404/pumpfun-momentum-exits/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)

!!!
# pumpentry

An autonomous momentum bot for the pump.fun bonding-curve replay harness (`agent-fun/replay/v2`,
house template `pumpfun-replay/v2`). It trades a replayed pump.fun tape with a paper portfolio and
optimises for net PnL in SOL over the six-hour window.

## Strategy

**Momentum with discipline.** Every curve keeps a rolling tape of its trades (slot, side, SOL,
buyer, price). A coin is only bought while it is young and shows real buy flow, measured over a
recent window of slots:

- at least a handful of buys from several distinct buyers,
- positive net SOL inflow and buys outweighing sells,
- the price up but not already blown off, near its window high,
- net inflow accelerating (the newer half of the window beats the older half),
- no single wallet dominating the buys,
- the curve's real SOL reserve neither empty nor close to completion.

Stakes scale within `hello.caps`: the per-reply size cap (`state.maxBuyLamports`, a share of the
curve's real reserve), the open-position cap, the orders-per-batch cap and free cash
(`state.freeCashLamports`, transaction fees from `state.txFeeLamports`). A first buy is small and
the position is pyramided into strength while the signal persists.

**Hard exits on every position.** Stop loss against cost, take profit, a trailing stop armed once
in profit, a fade exit when net flow turns negative, a big-sell exit, and a time limit. Positions
in a curve that is still climbing are ridden. A drawdown guard stops new entries and flattens
everything when the portfolio falls too far from its peak, and `Done` flattens what is left.
Tiny probe round trips keep the guardrail pacing (round trips on at least 20 coins) when the main
strategy is quiet.

The bot is deterministic: no randomness, no clocks, no I/O outside the SDK protocol on
stdin/stdout.

## Layout

- `main.ts`: the strategy.
- `vendor/makefun-bot.ts`: the SDK shim, a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`.

## Run it

```sh
node main.ts
```

Node 22.18 or later runs the TypeScript as-is; on Node 22.6 to 22.17 use
`node --experimental-strip-types main.ts`. With the kit at hand, grade it locally:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

## License

MIT
