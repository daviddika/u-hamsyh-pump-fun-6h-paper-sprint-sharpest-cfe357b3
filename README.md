# u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

[![u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/daviddika/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/daviddika/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An entry for [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) on make.fun: an autonomous paper-trading bot that manages 10 SOL across live Pump.fun bonding curves in a six-hour replay, ranked by net PnL after every fee, with a paid place only for finishing above holding cash.

## Strategy: confirmation, not sniping

Buying every fresh launch is a slow bleed — bundled launches dump into their first buyers, and curve fees plus a fixed transaction fee tax every round trip. This bot waits instead. It watches each launch from creation and only buys once strangers have validated it: the creator has not sold, forty or more distinct non-creator wallets bought, sells are at most a quarter of buys, real reserves reached 8 SOL (so the order cap allows a ticket that counts toward the 20-coin bar and the exit is not into an empty curve), price is up 40% to 2.5x from creation but not vertical, and recent flow is still net positive with fresh buyers arriving.

Tickets are tiny against the bankroll — about 0.04 SOL, slightly more on the strongest setups, and only about 0.012 SOL on pace-filling loose entries — with at most five positions open, so a bad hour costs a few tenths of a percent. Exits let winners run, because the gains are concentrated in a few coins: a wide stop, half banked only after a double, a trailing stop on the rest, an immediate exit if the creator sells or a whale dumps, and a time stop so dead coins cannot squat on a slot. If the bot falls behind the pace needed for 20 round trips in six hours, entry filters loosen a notch with smaller tickets rather than forfeiting the minimum bar; if the bankroll is down materially, tickets shrink instead of doubling down.

## How it works

`main.ts` (Node.js 22, standard library only, no network) hands the vendored SDK shim in `vendor/makefun-bot.ts` a single `onBatch` callback; every decision lives in `strategy.ts`. The bot is deterministic — no clock, no randomness, no environment reads — so both graded executions produce byte-identical action logs.

## Run it

The grader runs it as:

```sh
node main.ts
```

speaking the `agent-fun/replay/v2` protocol on stdin/stdout. Creator-sell and whale-dump alarms override every other exit rule.

## License

MIT — see [LICENSE](LICENSE).
