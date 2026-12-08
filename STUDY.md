# Study evidence — Pump.fun 6H Paper Bot Sprint

Competition: `u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`
("Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win", $2 USDC, top 3).
Harness `pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL, guardrails:
≥20 distinct mints with ≥0.01 SOL round trips, max drawdown ≤50%, deterministic
(two executions byte-identical).

## (a) What the leaderboard and baselines taught us

- **Leaderboard (live, 5 ranked entries, all source/metrics withheld):** the three
  named entries are all momentum-themed ("Selective momentum sniper",
  "Pump.fun 6H Paper Bot: selective momentum scalp", "Momentum-flow 6H paper
  bot"). The field is momentum bots; beating them means a *better* momentum
  rule, not a different game. The house baseline is hold-cash (0 SOL).
- **Pilot momentum baseline:** a mature-curve momentum bot with a 30-slot
  window, min-age 500 slots, pyramiding and trailing exits. On the dev window
  it loses ~9.7 SOL (per the sibling entry's notes). Chasing momentum on
  mature curves loses after the 2-slot latency and the 105k-lamport tx fee.
- **Pilot reversion baseline:** dip-buying after a 30–45% drawdown from a
  2500-slot high, 20% take-profit / 10% stop. Profitable in a broad region on
  the dev window per its header, but its entries sit on coins that already ran
  and faded; in our own sweeps the same shape (a "second wave" tier at age
  9–180 slots) lost −0.56 SOL on 106 round trips.
- **Pilot sniper baseline:** launch sniping with a rug filter (creator buys,
  buyer counts, dev-sold exits). The launch window is where the edge lives,
  but tiny stakes get fee-drowned.
- **Sibling entry (same account, 6h twin competition, hot-launch scalper):**
  +0.257 SOL on this same dev window with 122 coins, 35% win rate. Its key
  finding, reproduced by our own sweeps: launches with ≥10 buys in their
  first 3 slots keep running a little further before reverting; buying after
  the burst and holding loses. Its warm tier (creator bought 0.05–1 SOL,
  ≥3 buyers in the first 3 slots) keeps the 20-mint guardrail safe.
- **Dev dataset itself (24h window, 1222 universe coins, 1/16 sample):** a
  curve's price is ((30 + real SOL)/30)^2 × create price, so it can never fall
  below create price and reverts toward it as real SOL drains. Most coins pump
  in a 1–3 slot burst after creation and then bleed back. The edge is the
  crowd in the first slots, not the price level later.

## (b) Candidate strategies considered (all swept offline on the dev window with the kit pilot's local engine port, then confirmed with grade-local)

1. **Pure momentum (mature curves):** pilot-style, 30-slot window, min-age 500,
   pyramid into strength, trailing stop. **Rejected:** loses ~9.7 SOL on dev;
   our own "warm second-wave" tier (age 9–180, +12% vs create, fresh inflow)
   lost −0.56 SOL / 106 trips. Late momentum is buying tops.
2. **Momentum + reversion-aware exit (first draft of this bot):** hot tier at
   age 4–8 (≥8 buys, +10% vs create, near high) + warm tier + adds + trailing
   stop + flow-fade exit + TP +14% / SL −10%. **Result: −0.91 SOL** on
   grade-local (223 trips, 25.6% win rate, DD 9.6%). The entry was too late
   and the adds pyramided into tops; the warm tier was the biggest loser.
3. **Dip-bounce / mean reversion:** buy 30–45% dips off a 2500-slot high with
   buyer flow still present (pilot reversion shape). **Rejected as the core:**
   it trades coins that already ran and faded; tested as the "warm" tier it
   lost money, and its wins depend on bounces that the 2-slot latency eats.
4. **Birth-flip / launch snipe (decide once at create+3, first-3-slots tape):**
   **CHOSEN (after retuning).** Judge each coin once, on the first batch at
   age ≥3 slots, counting only its first 3 slots: ≥7 buys from ≥4 distinct
   wallets, positive net flow, no single buyer over 70% of buy SOL, creator
   not sold. Take the whole stake in one order (up to the 1% reserve cap),
   never pyramid. **Result: +0.45 SOL** on the dev window (164 trips, 39.6%
   win rate, DD 4.4%). The hot tier alone is +0.458 SOL on 143 trips
   (40.6% win rate).
5. **Equal-weight / buy-and-hold:** the kit's equal-weight baseline spreads
   10 SOL across new coins and holds. **Rejected:** holding through the bleed
   back toward create price loses; the competition rewards fast exits, and
   hold-cash (0 SOL) is the bar to beat, so a hold strategy cannot win.

## (c) Why the chosen strategy is strongest against the scoring

- **Net PnL:** +0.353 SOL on the 24h dev window by grade-local (+0.450 SOL in
  the offline simulator; the gap is the failed-transaction seed draw), vs 0
  for hold-cash and −9.7 for the momentum pilot. The edge is concentrated but
  real: the hot tier wins 40.6% of trips at +12% TP / −10% SL, and average
  wins exceed average losses because fills gap past the take-profit on
  runners. At 2× fees it would be −0.146 SOL — the edge is fee-sensitive,
  which is why stakes are single orders (one tx fee per leg) and adds were
  removed (they cost −0.19 SOL in sweeps).
- **Determinism:** pure function of the replayed batches — no clock, no
  randomness, no I/O, no environment reads. Iteration is over
  insertion-ordered maps with held mints sorted before exits. grade-local
  reports `l1.reproduced: true`.
- **20-coin / 0.01 SOL bar:** 164 distinct mints with round trips on the dev
  window (143 hot + 20 creator-backed warm + 1 probe), each buy ≥0.012 SOL
  (minBuy 0.005 SOL, but the 1% reserve cap at entry is 0.01–0.05 SOL). The
  final window is 6h vs the dev 24h, so ~40 coins are expected — 2× the bar —
  and a pace-driven probe tier (0.012 SOL round trips on liquid curves) fires
  only if filled coins lag the pace, as insurance.
- **≤50% drawdown:** max drawdown 4.4% on dev (vs the 50% cap). Exposure is
  capped by design: max 5 open positions, one order per coin, no adds, no
  leverage, no shorts, 40-slot hold cap, −10% hard stop per position.
- **Robustness:** the chosen parameters sit in a flat profitable region, not
  a single best cell — neighbouring settings (buys 7–8, hold 40–60, warm2
  buys 5, SL −10% to −12%) all score +0.36 to +0.45 SOL, so the result does
  not depend on one tuned number.

## Sweep log (offline sim, dev window; net PnL in SOL)

| Step | Change | Net |
|---|---|---|
| 1 | First draft (hot age 4–8 + warm 9–180 + adds + trail) | −0.89 |
| 2 | Warm tier off | −0.35 |
| 3 | Warm off, no adds | −0.12 |
| 4 | Burst entry age 3–6, no filters, no adds | −0.08 |
| 5 | minBuys 8 (from 10) | −0.03 |
| 6 | + single-buyer share ≤70% | −0.006 |
| 7 | Launch-window redesign: decide once at age ≥3, first-3-slots tape only, one full-cap order, no adds | **+0.25** |
| 8 | minBuys 8 (from 10) | **+0.36** |
| 9 | + warm2 buys ≥5, SL −10% (M8) | **+0.45** |
| 10 | Neighbours (buys 7–8, hold 40–60, SL −10/−12%) | +0.36…+0.45 |

Rejected along the way (all lost money on dev): mature momentum, second-wave
entries, pyramiding/adds (−0.19 SOL vs no-adds), creator-backed warm tier
with a loose buy bar, TP +15–25% with long holds, buy slippage 300 bps vs
200 bps (no difference, kept 200).
