# Sprint Momentum Bot

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/mift2609/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/mift2609/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A make.fun bounty entry for the **Six-Hour Pump.fun Paper Trading Sprint**
(https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05):
a deterministic paper-trading bot for fresh pump.fun memecoins, run by the
house `pumpfun-replay` template on a 6-hour replay of pump.fun chain data.

## Strategy

The replay fills an order 2 slots after it is decided, against the reserves
after that slot's last trade — and a hot fresh curve trades dozens of times
per slot. So "buy the pump" pays a pumped price, and the kit's dev data shows
every directional rule loses after fees (house pilots on the same data:
momentum -9.60 SOL, reversion -3.94 SOL, sniper -0.49 SOL). There is no free
edge here, so this bot is built to lose the least while clearing the
guardrails:

- **Entry:** buy each fresh coin at the earliest moment the size cap allows
  a minimum-size buy — real SOL reserve >= 1 SOL, so the 1% cap is
  >= 0.01 SOL — with a fixed stake of exactly **0.01 SOL**. One buy per
  coin, at most 5 open positions. A candidate not bought within 300 slots
  of first becoming buyable is dropped for good.
- **Exit:** take profit at **+25%**, stop loss at **-12%**, trailing exit
  (once the price peaked >= +15%, sell on an 8% pullback from the peak), and
  a **max hold of 8000 slots** (~28 min) so capital keeps turning over and
  the bot reliably reaches 20+ coins.
- **Costs:** ~1.25% curve fees per side plus 105k lamports tx fees per order;
  at a 0.01 SOL stake the dev replay loses ~0.0006 SOL per trade, the
  lowest of every variant tested.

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
