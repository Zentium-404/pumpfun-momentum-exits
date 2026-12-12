# Task: pump.fun paper-trading bot for a make.fun replay harness

Build a make.fun pumpfun-replay/v2 entry in THIS directory (the repository root).
The unpacked kit is at: /root/pumpkits/unpack/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-kit ("Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins"). Read these first:
- /root/pumpkits/unpack/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-kit/RULES.txt (the harness contract and transcript rules)
- /root/pumpkits/unpack/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-kit/sdk/ts/makefun-bot.ts (the SDK: runBot, onBatch, state, orders)
- /root/pumpkits/unpack/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-kit/baselines/baseline-equal-weight/main.ts and /root/pumpkits/unpack/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-kit/baselines/pilot/momentum/{main.ts,strategy.ts} (references for the API and ideas)

Deliverables in this repo root:
1. vendor/makefun-bot.ts: byte-identical copy of the kit's sdk/ts/makefun-bot.ts.
2. main.ts (Node 22, runs as `node /bot/main.ts` with this repo mounted at /bot): an
   autonomous strategy trading the replayed pump.fun tape. Optimize for NET PnL in SOL
   over a six-hour window (the ranking metric).
3. LICENSE: the MIT License, standard full text, with SPDX-License-Identifier: MIT.
4. README.md describing the strategy, with a "## Run it" section:
   ```sh
   node main.ts
   ```
   Leave the three make.fun badge lines as markdown image placeholders at the top
   (badge URLs exactly as the kit's readme template shows, using owner PLACEHOLDER-OWNER
   and repo PLACEHOLDER-REPO) - the parent agent fills them in.

Strategy requirements (write your own code, do not copy the baselines):
- Momentum with discipline: enter on young coins showing real buy flow (buyer count,
  buy/sell ratio, curve growth over recent slots), never buy a curve that is complete
  or nearly complete; scale stakes within hello.caps (max_open_positions,
  max_orders_per_batch, max_order_bps_of_real_reserve via state.maxBuyLamports).
- Hard exits: trailing stop and take-profit on each position, sell into strength;
  never hold to the end unless the curve is still climbing; flatten everything on Done.
- Deterministic: no randomness, no clocks, no I/O outside the SDK protocol on stdin/stdout.
- Pacing: respect cash and fee accounting via state.freeCashLamports and state.txFeeLamports.

Verification you MUST run and report:
1. Copy nothing else from the kit into the repo.
2. Local grade once smoke-level if possible:
   cd /root/pumpkits/unpack/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-kit && node cli/makefun.mjs grade-local --kit . --bot /root/pumpentry-b --driver docker 2>&1 | tail -20
   (if docker is unavailable, run the harness by hand: the SDK speaks the replay protocol on
   stdin/stdout - check main.ts parses with `node --experimental-strip-types --check main.ts`
   or a direct parse, and unit-test your strategy logic on a small synthetic batch stream you
   write to /tmp, printing the resulting PnL.)
3. Re-read main.ts once and make at least one small improvement edit afterwards, then re-run
   the smoke check.

Keep each reply conversational prose; explain what you did and what the outputs showed.
