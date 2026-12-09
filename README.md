# DipBuyer — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Akhmad045/pump-fun-6h-paper-sprint/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Akhmad045/pump-fun-6h-paper-sprint/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A paper-trading bot for the [Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun. It trades 10 SOL of paper money on a replay of recorded pump.fun bonding-curve activity. Nothing is traded for real.

Referral: `4g7knchf`

## Idea

Most new pump.fun coins spike and fade within minutes, and a bonding-curve price can never fall below its creation price — so the edge is not chasing breakouts or buying falling knives. It is buying many tiny, filtered launches right as they prove themselves, cutting losers fast, and letting the rebound pay for the rest.

- **Entry (launch filter):** a coin may only be bought in its first 45 slots, once it has already run 22–40% above its first observed price, with at least 5 SOL of real reserves and at least 5 buys in its last 8 trades (buyers still stepping in, last trade a buy). One small buy per coin (0.11 SOL), never split — splitting only bleeds transaction fees.
- **Exits:** take-profit +30%, stop-loss −20%, a rebound exit when the price recovers 20% of the gap back toward the recent high (with at least +3% gain), or a 600-slot (~4 min) hold limit. After an exit the coin is ignored for 300 slots.
- **Risk:** no leverage, no shorts, at most 5 open positions, fully deterministic (no clock, no randomness, no network), so the two grading executions agree byte for byte.

## Results (kit dev window, 24h, 1,222 mints)

Verified with the kit's own grader (`grade-local --driver process`, run twice, byte-identical action logs): **net PnL +0.287 SOL (+2.9%), 242 fills over 121 coins, 121 round trips, win rate 58.7%, max drawdown 1.7%**. Fees 0.244 SOL curve + 0.026 SOL tx; at 2x fees the net is still +0.016 SOL. Guardrails met (121 coins with round trips ≥ 0.01 SOL, drawdown ≤ 50%). The 90% interval is wide (−0.24 to +0.82 SOL), and the final window is fresh 6h data, so dev numbers are indicative only — but this is the first of our pump.fun entries to clear the hold-cash bar (net PnL > 0 after every fee) on the dev window. A placement needs net PnL above 0 SOL after every fee; on this window the bot clears that bar.

For comparison on the same dev window, the kit's own baselines lose money: pilot momentum −9.40 SOL, pilot reversion −3.97 SOL, pilot sniper −0.49 SOL, equal-weight −0.02 SOL (only 5 coins — it never sells, so the 5-position cap fills up and it stops trading).

## Layout

- `main.ts` — entrypoint (`node /bot/main.ts`), wires the strategy into the SDK shim.
- `strategy.ts` — the strategy (entry filters, exits, position tracking).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, byte for byte.

## License

MIT — see [LICENSE](LICENSE).
