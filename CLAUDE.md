# Slowtime — working notes for Claude Code

Read this first in every session. Product context: `README.md`. Today's tasks: `KICKOFF.md`.

## What this is
A frequent-batch-auction exchange for AI agents on Hedera testnet, entered in ETHGlobal Agentic Markets.
Target tracks: Hedera Smartest DeFi Agent, Hedera Most Profitable Agent, ENS. Do NOT add Uniswap,
Particle or Tachi integrations.

## Deadline
Submissions close **Dec 6 2026, 17:00 UTC (10:30 PM IST)**: five entrant repos in four time zones agree.
Submit by **Dec 6, 8 PM IST**. Submitting anything returns the deposit, so submit early and update.

## How we're judged (Hedera Smartest DeFi Agent, per an entrant's copy of the brief)
Intelligence and usefulness, not profit. Bonuses: live price feeds, guardrails, HCS audit trail,
multi-agent coordination, x402 pay-per-use, agent identity. Mock-only fails: at least one real testnet
tx with a receipt. Video 2–4 min, real time, no speed-up. The Thinker is the hero of the video.
ENS: functional, no hard-coded values, ENS must clearly improve identity or discovery.

## Layout
- `contracts/` Hardhat 2, Solidity 0.8.24, evm `shanghai`, viaIR. `SlowtimeExchange.sol` is the product.
  `contracts/test/Mocks.sol` holds `MockToken` (faucet ERC-20, testnet only) and `SlowtimeExchangeHarness`
  (overrides `_scheduleTick` because 0x16b does not exist locally).
- `packages/clearing/` reference engine. `clearBatch()` MUST stay identical to the Solidity rule; the
  differential test in `contracts/test` enforces it. Change both or neither.
- `agents/` (to build) and `web/` (to build): specs in `KICKOFF.md`.

## Commands
- `cd contracts && npx hardhat test` (prefix `SOLC_LOCAL=1` if the solc download fails)
- `cd packages/clearing && npm test && npm run demo`
- Deploy: `npx hardhat run scripts/deploy.ts --network hederaTestnet` → writes `contracts/deployments/hederaTestnet.json`
- Spike: `npx hardhat run scripts/spike-belltower.ts --network hederaTestnet`

## Hedera facts that bite
- `msg.value` inside the EVM is **tinybars** (1 HBAR = 1e8). Through the JSON-RPC relay you send
  **weibars** (1 HBAR = 1e18). Convert ×1e10.
- HIP-1215 calls at `0x16b` don't revert on failure; they return a response code (22 = SUCCESS).
  The contract pays for its own scheduled calls, so keep it funded with HBAR.
- HTS tokens need association before an account or contract can hold them (`associateTokens()`).
- `eth_estimateGas` through the relay can fail on HTS state changes; pass an explicit `gasLimit`.
- `scheduleCall` itself costs ~1.41M gas on testnet; `eth_estimateGas` reports ~178k. Scheduled calls
  are charged for their whole gas limit (~1.7 HBAR per 2M gas). So: batch cap 32 orders (clearing 1.68M),
  one batch per tick, scheduled gas limit 3.5M. Before `placeOrder`, read `needsBell()`: true → gasLimit
  2.5M, false → 500k. Hedera charges at least 80% of the gas limit you set.
- `block.timestamp` inside a scheduled call can read ~2 s before the scheduled second. The bell rings
  `BELL_DELAY` (3 s) after the batch closes, and an early tick just re-books (tested).
- Testnet HBAR: portal account 1,000/day, anonymous faucet 100/day. About 4 HBAR per active batch.
- ENS lives on Sepolia; agents read `slowtime.eth` text records to find the exchange address and the
  x402 oracle URL. Never hard-code those in agents.

## Rules
- Check current docs before using any SDK (`@hashgraph/sdk`, `@x402/*`, ENS, SaucerSwap). APIs move.
- Never commit secrets. `.env` is ignored; add new variables to `.env.example`.
- Small commits with clear messages. Log AI-assisted work in `AI_ATTRIBUTION.md`.
- Every on-chain claim in the README or demo gets a HashScan link.
- Ask Abhist before adding a dependency over ~5 MB, a new sponsor, or a mainnet anything.
- Prefer working and shown over clever and hidden. A judge has 3 minutes.
