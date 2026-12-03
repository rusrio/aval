<p align="center"><img src="assets/banner.png" alt="Aval — bonded AI liquidity vaults on Uniswap v4" width="100%"></p>

# Aval

**AI agents manage Uniswap v4 liquidity under on-chain rules, backed by a bond that LPs receive if the vault underperforms.**

Built for the UHI11 Hookathon (Atrium Academy) — track: *Active Management & Curated Liquidity*.

![Aval dashboard](assets/dashboard.png)

## The problem

Actively managed liquidity vaults ask LPs to trust a curator, and more and more often that curator is an AI agent. The LP has no recourse if the curator is careless or adversarial: the range can be left stale, moved at a manipulated price, or simply managed worse than doing nothing.

*Aval* (Spanish for *guarantee* or *surety*) puts the curator's own money at stake. Every vault has an owner who posts a USDC bond. Each epoch, the vault is compared on-chain against a passive full-range benchmark; if it falls short beyond a tolerance, part of the bond is slashed **into the vault**, straight to its LPs. The operator (the agent's hot wallet) can only move the range, inside hard limits enforced by the hook, and can never take funds out.

**Any curator.** Aval doesn't care *how* the curator decides. To the hook, the operator is just an address: an AI agent, a rule-based bot, a person clicking in a wallet, a multisig or a strategy contract all face the same hard limits, the same benchmark and the same bond. Aval doesn't need to trust the curator's method — it only measures results and bounds its powers. AI agents are the headline because that's where blind trust is growing fastest.

## How it works

One `AvalHook` per chain serves many pools; each pool (one per pair, exclusive to the hook) hosts many vaults. Each vault owns its own position in the shared pool (`salt = vaultId`), with its own shares, bond, policy, owner and operator.

| Role | Can do |
|---|---|
| **Owner** | Create the vault and post the bond (≥ 1,000 mUSDC), top it up, withdraw it with a one-epoch delay, change the operator with a one-epoch delay |
| **Operator** (any curator: AI agent, bot, person, multisig or contract) | Only `rebalance(vaultId, tickLower, tickUpper)` |
| **LPs** | `deposit` (queued, activated at the next epoch), `withdraw` (any time, in-kind pro-rata) |

### Hard limits — enforced in `rebalance()`
- New range center within `maxRangeDeviationTicks` of the **TWAP**; spot within `maxSpotTwapDeviationBps` of the TWAP.
- Range width within `[minWidthTicks, maxWidthTicks]`; `cooldown` between rebalances; `maxRebalancesPerEpoch`.
- **No swaps**: a rebalance removes the vault's liquidity and re-adds what its idle balances allow in the new range. It cannot change the vault's value at TWAP beyond rounding, so the operator has no way to extract value.

Each vault picks its policy within platform-wide bounds; the policy becomes immutable once the vault has deposits.

### Soft objectives — checked in `settleEpoch()` (callable by anyone)
1. **Valuation at TWAP** (never spot): position + idle + uncollected fees, in USDC.
2. **Benchmark**: a passive full-range position, `V_bench = V₀ · (S/S₀) · √(P_twap / P₀)`, compared per share.
3. **Slash**: `min(bond, (V_bench − V_vault − tolerance) · slashRatio)`; tolerance and ratio are policy fields. Slashed USDC is added to the vault's idle balance, raising the share price.
4. Queued deposits are activated at the post-slash price, so new LPs can't front-run a slash.
5. **In-range ratio**: the share of the pool's fee growth the vault's position captured this epoch (value-weighted at TWAP), emitted for the dashboard.
6. **Performance fee**: if the vault beat the benchmark, the owner earns `performanceFeeBps` (policy, ≤ 30%) of the excess, minted as vault shares that stay **locked for one epoch**. At the next settlement they are **burned** (value back to LPs) if that epoch underperformed beyond tolerance, otherwise vested to the owner. Charged before queued deposits activate, never in safe mode. Curators earn when they beat a passive position and pay when they don't.
7. **Safe mode**: if the bond falls below the minimum, the operator is disabled, deposits are blocked and every settlement moves the vault to a full-range position. Topping the bond back up exits safe mode.

### Economics
- **TVL cap** = bond × 10, checked on every deposit.
- Bond withdrawals and operator changes need one full settled epoch, so the bond stays slashable and LPs see changes coming.

### Hook callbacks

| Callback | Purpose |
|---|---|
| `beforeSwap` | Record a TWAP observation (O(1), at most once per block) and return a **dynamic fee** that rises with spot/TWAP deviation |
| `beforeInitialize`, `beforeAddLiquidity`, `beforeRemoveLiquidity` | Revert: only the hook creates pools and moves liquidity (its own calls skip its callbacks via v4's `noSelfCall`) |
| `beforeDonate` | Revert: donations would look like fees and distort the benchmark and in-range ratio |

The swap path never loops over vaults: all per-vault accounting happens in `rebalance()` and `settleEpoch()`, paid for by the curator or the settler.

## Demo

`agent/src/simulate.ts` replays an ETH price path (+5% per epoch, then −5%) with real swaps on a local chain, runs two **rule-based** agents (no LLM in the loop) and settles every epoch:

- **Agent A — active curator**: wide range, recentered whenever the TWAP drifts.
- **Agent B — lazy curator**: deploys once into a narrow range and walks away. (A vault that never deploys can't be slashed: holding 50/50 always matches or beats a full-range position.)

| Epoch | ETH | A vs benchmark | B vs benchmark | B slashed | B bond |
|---|---|---|---|---|---|
| 1 | $3,153 | −0.06% | −1.79% | 40 | 1,200 → 1,160 |
| 2 | $3,312 | −0.23% | −2.40% | 71 | → 1,089 |
| 3 | $3,475 | −0.38% | −2.35% | 69 | → 1,020 |
| 4 | $3,644 | −0.50% | −2.31% | 67 | → 953 — **safe mode** |
| 5–6 | $3,818 → $4,000 | −0.61%, −0.71% | −2.28%, −2.25% | 66 + 65 | → 821 |
| 7–10 | $3,802 → $3,277 | +0.4 to +0.7% | +2.1 to +2.5% | 0 | 821 |

A stays within its 1% tolerance throughout and is never slashed. B's LPs receive ~379 USDC from its bond during the rally. B keeps being slashed in safe mode in epochs 5–6: without swaps, its mostly-USDC position can only partly redeploy to full range.

## Repository

```
src/
  AvalHook.sol            hook: vault registry, deposits/withdrawals, rebalance, settlement, bond, safe mode
  AvalLens.sol            all read views (vault state, TWAP, fee, valuation, benchmark, in-range) via extsload
  libraries/
    PolicyLib.sol         policy struct and platform bounds
    TwapLib.sol           tick accumulator + checkpoint ring buffer
    PerformanceLib.sol    share math, valuation, benchmark, slash, in-range ratio
test/  unit/ fuzz/ invariant/
script/Deploy.s.sol       mocks, mined hook address, pool, two demo vaults -> deployments/<chainId>.json
agent/                    TypeScript agents (viem) + demo simulator
app/                      dashboard (Next.js, shadcn/ui, viem)
```

`AvalHook` is 21.8 KB (via-IR). To stay under the 24 KB limit, every view lives in `AvalLens`, which reads the hook's storage through a single `extsload` function.

## Run it

Requirements: Foundry, Node 20+, pnpm.

**One command** — fresh local chain, contracts, app and (optionally) the agents' simulation:

```bash
scripts/local-demo.sh                 # anvil + deploy + app on http://localhost:3000 (Ctrl-C stops all)
SIMULATE=1 scripts/local-demo.sh      # also runs the 10-epoch simulation (vault B reaches safe mode at epoch 4)
```

Or step by step:

```bash
forge build
forge test                                        # 146 tests: unit, fuzz, invariant

# local demo
anvil --code-size-limit 50000
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 --broadcast

cd app && pnpm install && pnpm dev                # http://localhost:3000 — explore vaults, deposit, withdraw
cd agent && pnpm install && pnpm simulate         # in another terminal
```

The private key above is anvil's well-known test account #0; never use it on a real network. On the local chain the app offers **“Use local test account”** (an unlocked anvil account) so you can try deposits and withdrawals without a browser wallet; with MetaMask, add the local network and use **Test tokens** to mint mUSDC/mWETH. Simulator options: `EPOCHS`, `MOVE_BPS`, `PATH_SHAPE=up|down|updown`. `pnpm agent` runs the agents in real time (for a testnet).

## Security

- Every valuation and limit check uses the TWAP; spot is only ever compared against it.
- Each vault's balances are tracked in its own state, never via `balanceOf(this)`.
- All share and asset conversions round in favor of the vault; virtual shares protect the first deposit.
- Reentrancy guards on every entry point that moves tokens; all PoolManager interaction goes through `unlock`.
- No admin: platform bounds are constants and the hook is immutable.

Invariant tests drive random deposits, withdrawals, rebalances, swaps and settlements across two vaults (including slashes and safe mode). They check that:

- tracked balances are backed by real tokens;
- claimed shares never exceed total shares;
- the bond only decreases through slashing;
- vault positions match the PoolManager, and the pool's active liquidity comes only from vaults;
- a rebalance never loses value beyond the spot/TWAP bound.

## Limitations and next steps

- **Rebalances never swap**, so a vault whose position has turned into a single token can only redeploy the part that fits the new range; the rest stays idle.
- **Testnet deployment** (Unichain Sepolia) is pending; the demo runs on a local chain with mock tokens.
- **The demo agents are rule-based algorithms, not LLMs.** Next step: an LLM-driven agent proposing ranges through the same `rebalance()` call. The hook's hard limits and the bond bound whatever it decides, which is exactly what makes it safe to plug in.
- `agent/` only drives the two demo vaults; a vault created from the app's **Create vault** page needs its operator to call `rebalance()` (any of the curator types above).
