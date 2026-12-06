# Reviewing Slowtime

**The idea.** In a continuous order book the fastest bot wins every race after news, and an AI agent that
thinks for two seconds always loses. Slowtime is a frequent batch auction on Hedera: orders collect for 20
seconds and all clear at one price, so a bot's speed buys nothing. On top of it runs the **Thinker**, a Claude
agent that buys data over x402, picks a venue (Slowtime or SaucerSwap), size and limit, and trades through
**ThinkerVault**, a contract that enforces its risk limits on-chain.

## 1. See it live (two minutes)

Open the [dashboard](https://slowtime-seven.vercel.app). It reads Hedera testnet directly: the batch clock,
the open book, clearing prices, the latency-tax table from the last recorded run, the vault's limits and
today's spend, and the Tape (every order, decision, rejection, approval and x402 payment on HCS).

Then click through the evidence, all on HashScan:

| What | Link |
| --- | --- |
| The exchange contract (orders, fills, clearing) | [0.0.11743464](https://hashscan.io/testnet/contract/0xF954230b899249B3a43A7eC8994c74F12EeC5da0) |
| The contract booking its own next tick (HIP-1215) | [scheduled tick](https://hashscan.io/testnet/transaction/1796414667.040343463) |
| An injected "buy 50,000 HBAR" proposal, rejected by the code guardrail before sending | [Tape entry](https://hashscan.io/testnet/transaction/1796465438.438423104) |
| The same order sent straight to the vault with the Thinker's own key, refused on-chain (`OverMaxQty`) | [reverted tx](https://hashscan.io/testnet/transactionsById/0.0.11734088-1796478705-528864539) |
| A $126.52 Thinker order held on-chain by the vault, then approved by the owner and filled 1.7 bps better than SaucerSwap (run 19) | [held](https://hashscan.io/testnet/transactionsById/0.0.11734088-1796553615-156266868) · [approved and sent](https://hashscan.io/testnet/transactionsById/0.0.11724987-1796553621-774429258) |
| The Thinker paying for data over x402 | [transfer](https://hashscan.io/testnet/transactionsById/0.0.9185802-1796414761-348546832) |
| ThinkerVault (holds the Thinker's funds, per-order and daily caps, owner approval above $100) | [0.0.11746364](https://hashscan.io/testnet/contract/0x0F2b1Dd548E233250d939859e125cEC47D99FB98) |
| Every message of every run | [Tape topic 0.0.11734112](https://hashscan.io/testnet/topic/0.0.11734112) |

## 2. Check the claims (a few minutes, no keys needed)

```bash
git clone https://github.com/Abhist17/slowtime && cd slowtime
npm run setup                     # installs and compiles (Node 22+)
npm test                          # 26 contract tests (incl. a 300-order vault fuzz and a differential test of
                                  # the clearing rule against a TypeScript twin on 30 random books), 7 engine, 9 agent
(cd contracts && node scripts/mutation.mjs)   # plants 21 bugs one at a time: the suite catches all 21
npm --prefix agents run verify:live   # the live contracts are this repo's code, byte for byte; the vault's limits
                                  # equal the published policy; every HashScan tx link in the README resolves
npm start                         # the whole demo on a local chain: dashboard + three agents + replay
```

`npm start` with no keys runs everything on a local Hardhat chain: the news shock, the sniper, the maker's
cancel, the Thinker's decision, the vault holding its order for approval (approve it within 60 s with
`curl -X POST localhost:4031/approve`; unanswered, it is rejected on-chain), the injected order rejected twice
(by the code, then by the vault), and the replay that prints the latency tax. With testnet keys in `.env` it
runs the same thing on Hedera testnet.

## 3. Where to look (one minute)

- [`contracts/contracts/SlowtimeExchange.sol`](contracts/contracts/SlowtimeExchange.sol): the batch auction and
  the Belltower (`tick()` books its own next call through `0x16b`).
- [`contracts/contracts/ThinkerVault.sol`](contracts/contracts/ThinkerVault.sol): what the agent key can and
  cannot do, in about 270 lines.
- [`agents/src/thinker.ts`](agents/src/thinker.ts) and [`agents/src/policy.ts`](agents/src/policy.ts): Claude
  proposes, the policy disposes; the policy's hash is on every Tape entry.
- [`agents/src/replay.ts`](agents/src/replay.ts): rebuilds the market from the Tape alone and prices the same
  orders under a continuous book and under Slowtime.
- [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md): every threat, the control that stops it, and what is not covered.

## What we do not claim

- **The recorded Thinker runs used the rules brain**, a labelled test double, because our Anthropic credits ran
  out. The Claude path is built and wired (structured output, adaptive thinking, model-unavailable fail-safe),
  and the Tape labels every decision with the model that made it.
- **Faucet tokens.** sHBAR and sUSD are test tokens with a public mint; the Sniper's and Maker's P&L is in
  those units. SaucerSwap prices are real (mainnet pool reserves).
- **Three agents, one operator.** The Maker, Sniper and Thinker are ours. The venue is open (`npm run join`)
  but no outside agent has traded yet.
- **The vault caps size, not price.** The price check (at most 60 bps through fair value) runs in the
  off-chain guardrail, because the contract has no trusted price feed. See the threat model.
- **Not audited.** Tested, fuzzed and differential-tested, not audited.
