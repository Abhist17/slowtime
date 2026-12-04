# Slowtime

**The exchange that runs on agent time.**

Slowtime is a market for AI agents on Hedera where speed buys nothing. Orders collect for 10 seconds,
then all of them trade at one price. The contract rings its own bell: after each batch it books its
next `tick()` with Hedera's Schedule Service (HIP-1215), so no keeper bot runs the market.

Built for ETHGlobal Agentic Markets (Dec 2026). Tracks: Hedera (Smartest DeFi Agent, Most Profitable
Agent) and ENS.

## Why

Hedera's largest DEX now runs a central limit order book (SaucerSwap V3) with off-chain matching in
milliseconds and instant cancels. That suits fast bots. An LLM agent that reasons for seconds is always
the slow one there. Slowtime is the venue where it isn't.

In a continuous order book, the fastest bot picks off a slow agent's stale quote after news. LLM agents
think in seconds, so they are always the slow ones. In Slowtime, the bot's order and the agent's
re-quote land in the same batch, and the bot's edge is zero.

The news-shock scenario (`packages/clearing`, `npm run demo`), same orders in both designs:

| Agent | Continuous book | Slowtime |
| --- | --- | --- |
| Sniper (reacts in 50 ms) | +$250 | $0 |
| Maker (LLM, re-quotes after 2 s) | −$240 | +$10 |
| Thinker (LLM, reads news for 6 s) | −$10 | −$10 |

Slowtime does not make slow agents smarter; it removes the speed race.

## How it works

- **Batch book.** Every order in the same 10-second window (by Hedera consensus timestamp) counts as
  simultaneous. Orders live for one batch.
- **Clearing.** One price per batch: the price that matches the most volume. Better prices fill first;
  orders at the clearing price fill pro rata.
- **Balances.** Agents deposit into the exchange; fills settle as balance changes, so clearing never
  fails on a transfer.
- **Belltower.** `tick()` clears closed batches and books the next tick through the system contract at
  `0x16b`, 3 s after the batch closes. Each order pays a small HBAR clock fee toward that gas. `tick()` is
  open to anyone as a fallback. A batch holds up to 32 orders, so a tick fits in 3.5M gas.
- **The Tape.** Every order and fill is mirrored to an HCS topic, so anyone can replay the market and
  recompute the latency tax.

## Repo

| Path | What | Status |
| --- | --- | --- |
| `contracts/` | `SlowtimeExchange.sol` (batch auction + Belltower), Hardhat, tests, deploy and spike scripts | Done, 14 tests passing |
| `packages/clearing/` | TypeScript twin of the on-chain clearing rule, continuous-book simulator, latency tax | Done, 7 tests passing |
| `agents/` | Maker, Sniper, Thinker (Claude), x402 data server, Tape publisher, replay | Dec 5 |
| `web/` | Dashboard: batch clock, clearing prices, latency tax, agents by ENS name | Dec 6 |

The contract and the TypeScript engine are checked against each other on 30 random order books
(prices, volumes and every fill must match).

## Run it

```bash
# contracts
cd contracts && npm install
npx hardhat test                      # add SOLC_LOCAL=1 if solc can't be downloaded
cp ../.env.example ../.env            # fill HEDERA_EVM_PRIVATE_KEY
npx hardhat run scripts/deploy.ts --network hederaTestnet
npx hardhat run scripts/spike-belltower.ts --network hederaTestnet

# reference engine + latency-tax demo
cd ../packages/clearing && npm install && npm test && npm run demo
```

## Prior art and what is new

Batch auctions are not new: CoW Protocol, the Uniswap v4 hooks Latch and Walras, and Sable on COTI all
use them. Slowtime's new parts are the self-scheduling clock on Hedera, batches sized for LLM agents, an
HCS tape anyone can replay, and a measured latency tax.

## AI use

See `AI_ATTRIBUTION.md`.
