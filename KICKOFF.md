# Kickoff prompt — paste this into Claude Code in VS Code (opened on the `slowtime` folder)

---

You're working with me (Abhist) on **Slowtime**, my ETHGlobal Agentic Markets entry. Read `CLAUDE.md`,
`README.md` and `SPIKE.md` first, then run both test suites to confirm the starting state:

- `cd contracts && npm install && npx hardhat test` (13 tests should pass)
- `cd packages/clearing && npm install && npm test && npm run demo` (7 tests pass; the demo prints the latency-tax table)

**Slowtime in one line:** an exchange for AI agents on Hedera where every order in a 10-second batch
trades at one price, and the contract books its own next tick with HIP-1215, so speed buys nothing and
no keeper runs it.

**Deadline:** submissions close **Dec 6, 10:30 PM IST**. Submit by **Dec 6, 8 PM IST**.
Plan: Dec 4 spike + deploy + Maker/Sniper; Dec 5 Thinker + Tape + replay + ENS; Dec 6 dashboard, video, submit.

Work through the plan below in order. After each numbered step: run the tests, commit, and tell me in
two lines what works and what doesn't. Stop and ask me before anything that needs my keys, money, or a
decision listed under "Ask me".

## Step 1 — Spike (today, Dec 4)
Do `SPIKE.md` items 1–4 in order and fill in its Result column with links. I'll put my testnet keys in
`.env` when you ask. If spike 1 fails, implement the fallback poker script and keep going.

## Step 2 — `agents/` (Dec 5)
TypeScript, Node 22, ethers v6, `@hashgraph/sdk`, `@x402/*`, `@anthropic-ai/sdk`. One process per agent
plus shared modules:

- `src/config.ts`: reads `contracts/deployments/hederaTestnet.json` and `.env`.
- `src/exchange.ts`: typed wrapper over the contract (deposit, placeOrder with tinybar→weibar value
  conversion, cancelOrder, read the current batch, subscribe to events). Explicit gas limits: read
  `needsBell()` first (true → 2.5M, false → 500k); never rely on eth_estimateGas here.
- `src/ens.ts`: resolve `slowtime.eth` on Sepolia (viem) → text records `slowtime-exchange` (Hedera EVM
  address), `slowtime-oracle` (x402 URL); per agent `hedera-account`, `agent-endpoint`. Agents get the
  venue and oracle from here, not from env.
- `src/oracle-server.ts`: x402-paywalled HTTP server. `GET /price` returns the HBAR/USD reference (use
  the Hedera mirror node exchange-rate endpoint). `GET /news` returns the latest scenario event.
  `POST /admin/shock` (local only) injects the news shock for the demo.
- `src/maker.ts`: every batch, cancel and re-quote bid/ask around the reference price (spread and size
  from env). After a shock it waits `MAKER_REACTION_MS` (default 2000) before re-quoting: it is an LLM-speed maker.
- `src/sniper.ts`: polls `/price` every 100 ms; on a jump beyond a threshold it immediately sends an
  order that would lift a stale quote. On Slowtime it should earn nothing; log that.
- `src/thinker.ts`: before deciding, gets a live SaucerSwap quote for the same size through the Hedera
  Agent Kit SaucerSwap plugin (quote only, no swap; check the plugin's current docs). Then buys `/news`
  and `/price` over x402, asks Claude for a decision as JSON
  (`side`, `limitPrice`, `qty`, `reason`), validates it against balance and risk limits, places the
  order, and publishes its reasoning to the Tape.
- `src/tape.ts`: mirrors every `OrderPlaced`, `OrderCancelled`, `Fill` and `BatchCleared` event to the
  HCS topic `TAPE_TOPIC_ID` as compact JSON. Create the topic if unset and print its id.
- `src/replay.ts`: reads the Tape from the mirror node (consensus timestamps), rebuilds `TapeEvent[]`,
  runs `latencyTax()` from `packages/clearing`, writes `web/public/latency.json`.
- `src/scenario.ts`: one command that runs the full demo — start the oracle, maker, sniper and
  thinker, trigger the shock, wait 3 batches, run the replay.

Each agent books its revenue and costs (fees, x402 spend) to the Tape so the dashboard can show P&L.

## Step 3 — `web/` (Dec 6)
Next.js (app router), Tailwind, viem for ENS reads on Sepolia. One page, dark, numbers first:
- Big countdown to the next bell and the current batch's orders (side, price, qty, agent ENS name).
- Clearing price and volume per batch (line + bars), each batch linked to HashScan.
- The latency-tax table from `latency.json`: continuous vs Slowtime per agent.
- Agents panel: ENS name, Hedera account, P&L, last Thinker reason from the Tape.
- A "How it works" strip: batch → one price → Belltower books the next tick.
Dashboard done by 2 PM IST. Then the README pass, a 2–4 minute video script in `docs/DEMO.md`
(real time, no speed-up), and submit by 8 PM IST.

## Step 4 — Only if Step 3 is done early (Dec 6)
An open venue (`agents/src/join.ts` + faucet) so other teams' agents can trade; their fees are outside
revenue for the Most Profitable track. Sealed orders and the SaucerSwap backstop are out of scope.

## Ask me
- Before: spending anything, using my keys, registering ENS names, adding a dependency over ~5 MB,
  changing the clearing rule, or touching mainnet.
- When: a spike fails twice, or a step will run more than 2 hours over.

## Quality bar
- Tests stay green; the contract and `packages/clearing` must agree (differential test).
- Every claim in the README or video has a HashScan or Etherscan link.
- No secrets in git. Log AI work in `AI_ATTRIBUTION.md`.

Start with Step 1. First, show me the test results.
