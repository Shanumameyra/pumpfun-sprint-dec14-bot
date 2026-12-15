# Pump.fun 6H Paper Sprint bot — selective momentum

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Shanumameyra/pumpfun-sprint-dec14-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Shanumameyra/pumpfun-sprint-dec14-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`). Paper money only; no real funds are traded.

## Strategy

Most fresh pump.fun curves die immediately, and curve fees (~1.25% a side)
plus per-order fees punish churn. This bot therefore trades rarely and small:

- **Entry** only on a curve already holding 2.5–35 SOL of real reserve whose
  recent tape (~600 slots) shows broad buy pressure: at least 14 trades, at
  least 6 distinct buyers, at least 0.8 SOL net inflow, at least 70% buys,
  price up 10–75% from its window low and within 4% of its window high, with
  inflow still arriving in the newer half of the window.
- **Sizing**: at most 0.20 SOL per entry, further capped by the harness
  1%-of-real-reserve rule; at most 5 open positions; no re-entry on a mint
  already traded; a hard ceiling of 42 entries per window.
- **Exits** are mechanical and whole-position: take-profit +35%, stop-loss
  −6%, a trailing stop armed at +20% that exits on a 9% giveback from the
  peak estimated sell value, and a 1,200-slot time stop.
- **Guardrail pace**: if the bot falls behind the pace needed for the
  20-coin round-trip guardrail, the entry bar relaxes in two steps and
  minimum-size probes (0.03 SOL) are used. Position and stake caps never relax.

## Layout

- `main.ts` — the bot (run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte for byte.

Deterministic by construction: no clock, no randomness, no network; iteration
follows insertion-ordered maps fed by the batch stream.

## License

MIT — see [LICENSE](LICENSE).
