# Sprint Momentum Bot

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/mift2609/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/mift2609/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A make.fun bounty entry for the **Six-Hour Pump.fun Paper Trading Sprint**
(https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05):
a deterministic paper-trading bot for fresh pump.fun memecoins, run by the
house `pumpfun-replay` template on a 6-hour replay of pump.fun chain data.

## Strategy

Fresh bonding curves mostly pump hard and then fade, so the bot rides only
the early push and gets out fast:

- **Entry:** once a coin has at least 4 trades, its price is >= 10% above the
  first price seen for it, and its real SOL reserve is big enough for a
  >= 0.02 SOL buy, buy a fixed **0.05 SOL** stake. One buy per coin, at most
  5 open positions.
- **Exit:** take profit at **+35%**, stop loss at **-20%**, trailing exit
  (once the price peaked >= +20%, sell on a 12% pullback from the peak), and
  a **max hold of 4000 slots** (~14 min) so capital keeps turning over and the
  bot reliably reaches 20+ coins.
- **Costs:** ~1.25% curve fees per side plus 105k lamports tx fees per order;
  a 0.05 SOL stake needs only a ~3% move to break even.

## Determinism

The bot is a pure function of the harness `hello` message and the batches it
sees: no clock, no environment reads, no `Math.random`. Two runs produce
byte-identical action logs.

## Layout

- `main.ts` — the entrypoint, run as `node main.ts` (Node 22.18+).
- `vendor/makefun-bot.ts` — the kit's replay-v2 bot shim (vendored).
- `.makefun/owner.json` — claim file naming the payout wallet.

## License

MIT — see [LICENSE](LICENSE).
