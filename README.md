# Confirmed-Momentum Scalper — Pump.fun 6H Paper Bot Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/azkamahvin88/pump-fun-6h-paper-bot-sprint-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/azkamahvin88/pump-fun-6h-paper-bot-sprint-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Confirmed-momentum scalper for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty ($2 USDC, top 3 share). The bot paper-trades 10 SOL on a replay of pump.fun bonding-curve activity (harness `pumpfun-replay/v2`, protocol `agent-fun/replay/v2`).

## Strategy

On this market the money is made in the first minutes of a coin's life. A launch that is still accelerating a few slots after creation — many distinct buyers, price up double digits from create and sitting at its young high, net SOL still flowing in, creator not selling — is worth a small, fast trade. A launch that only spiked once and is already bleeding is not. So entries need confirmation over several events, not one tick:

- **HOT tier** (age 4–8 slots): ≥8 buys from ≥4 distinct wallets, price +10% vs create, sitting within 3% of its young high, positive net flow, no single buyer over 70% of buy SOL, creator has not sold. Target stake 0.4 SOL.
- **WARM tier** (age 9–180 slots): ≥5 buys in the last 15 slots from ≥3 distinct wallets, price +12% vs create, within 4% of its 15-slot high, net inflow ≥0.3 SOL and still accelerating (newer half ≥ older half). Target stake 0.15 SOL.
- Positions are built in small adds only while the price holds above the last buy and flow stays positive (max 4 adds).
- Exits are fast and reversion-aware: **+14% take-profit, −10% hard stop-loss**, a trailing stop once up 7% (exit on a 12% fall from peak), a hold cap (60 slots hot / 240 warm), and immediate exit when the creator sells, when a single ≥1 SOL sell lands, or when net flow over the last 10 slots turns below −0.5 SOL.
- A pace-driven probe tier keeps the 20-mint guardrail safe on short windows: tiny 0.012 SOL round trips on liquid curves when filled coins lag the pace.

Fully deterministic: no clock, no randomness, no I/O — the two graded executions produce byte-identical action logs. See `STUDY.md` for the evidence behind these choices.

## Dev-dataset results (grade-local, process driver, bot run twice)

| Metric | Value |
|---|---|
| Net PnL | **+0.0000 SOL (pending — filled in after grading)** |
| Return | — |
| Distinct mints | — |
| Round trips ≥ 0.01 SOL | — (guardrail: ≥ 20) |
| Fills | — |
| Max drawdown | — (guardrail: ≤ 50%) |
| Determinism | two runs reproduced byte-identically (`l1.reproduced: true`) |

## Run it

```sh
node main.ts
```

`main.ts` (Node 22, zero dependencies) speaks the harness protocol on stdin/stdout; the strategy lives in `strategy.ts`. No network, no model calls.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
