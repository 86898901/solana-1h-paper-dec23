[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/86898901/solana-1h-paper-dec23/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/86898901/solana-1h-paper-dec23/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

# First Bounce

A deterministic long-only paper bot for the Solana hourly replay. It looks for an oversold market that has started to recover and still has room to return to its recent mean.

## Trading rules

- After 25 observed closes, flag a dip when the 20-close population z-score falls below −1.2, rolling 14-change RSI is below 35 and the 24-period EMA has declined less than 1.5% over six observations.
- Buy on a higher close at the signal or within two more hours if the trend filter still passes, z is below −0.2 and RSI is at most 55. The distance to the mean must exceed estimated round-trip fees, slippage and pool impact by more than 25%. Deeper dips get priority.
- Exit when z exceeds −0.2, RSI exceeds 55 or 18 bars have elapsed since the fill. Stop at a 5% loss against fee-inclusive cost. Wait four bars after a filled sale before reentry.
- After 36 scored bars, if fewer than four buys have filled, use up to two slots for the strongest available 24-hour returns, even if all are negative. These smaller positions exit after ten bars, or from bar five if momentum turns negative. The same loss stop applies. Four round trips target eight fills. Rejections, gaps and end-of-replay liquidation can leave fewer.

## Risk and execution

Target 17% of equity per dip and 6% per fallback, with four positions total. Scale down inversely when the root mean square of the last 20 returns exceeds 1.2%. Limit estimated entry impact to about 20 bps. Respect cash, weight room, minimum buy size and the order cap. At 18% portfolio drawdown the bot requests exits and disables new buys for the rest of the replay.

The SDK handles JSON lines and bigint accounting. Warmup builds history without orders. Indicators use observed closes, and momentum requires a close exactly 24 batches back. Only symbols with current bars can trade. Decisions fill at the next open subject to slippage limits of 200 bps on buys and 300 on sells. Stops cannot guarantee a fill or a drawdown ceiling.

## Run and test

Use Node 22.18 or later. No package installation is required. A replay stream contains a hello, consecutive batches and a done message.

```sh
node main.ts < replay.ndjson
node tests/strategy.test.mjs
```

From the unpacked kit directory, grade the committed bot with the local process driver.

```sh
node cli/makefun.mjs grade-local --kit . --driver process --bot /absolute/path/to/repo
```

The development replay spans 136 hours. The separate 72-hour final determines ranking and the margin over buy-and-hold. The bot counts scored hours from the end of warmup and processes batches until done.
