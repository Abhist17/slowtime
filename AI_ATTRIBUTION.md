# AI attribution

This project was planned and built with Claude (Anthropic) as a coding assistant, under the
direction of Abhist Kamle.

- Idea research and selection: Claude, reviewed and chosen by Abhist.
- `contracts/contracts/SlowtimeExchange.sol`, its tests, deploy and spike scripts: first version
  written by Claude on Dec 4 2026.
- `packages/clearing/`: first version written by Claude on Dec 4 2026.
- Later work: log each AI-assisted change here (date, files, what).
- Dec 4 2026 (Claude): clock-slack fix (BELL_DELAY, CLOCK_SLACK), batch cap 32, one batch per tick,
  `needsBell()`, scheduled gas 3.5M, new early-tick test, docs updated with testnet findings.
- Dec 5 2026 (Claude): past-winner research (kept outside the repo), revised plan in `KICKOFF.md`; Hardhat loads the
  root `.env`; `agents/` first version: config, exchange wrapper, batch clock, SaucerSwap/mirror price feed,
  HCS Tape, x402 oracle (in-process facilitator), Maker, Sniper, Thinker (Claude + policy guardrails +
  human approval + ENS policy check), fallback bell, account setup, replay, scenario runner.
- Dec 5 2026 (Claude): testnet runs 2-6 and the fixes they forced: native Hedera `ContractExecuteTransaction`
  for orders and cancels (~2 s instead of 8-12 s through the relay; `probe-native.ts` showed msg.sender stays the
  EVM alias), parallel maker quotes, gas budget from contract state (bell for the first orders of a batch,
  roll-over risk), local nonce floor for relay transactions, sniper fires before logging, scenario shocks only
  after the maker's quotes are on the book, replay scoped to one run, `balances` and `topup` scripts.
- Dec 5 2026 (Claude): `web/` dashboard first version (Next.js 16, Tailwind 4, viem): countdown, open batch,
  clearing price and volume charts, latency-tax table, agent cards, the Tape feed, ENS-aware venue discovery.
- Dec 5 2026 (Claude, directed by Abhist): redeploy with 20 s batches (Abhist's decision after runs 2-11 showed
  10 s was too tight for testnet latency); maker waits out block-timestamp lag; relay-read retries; oracle
  warm-up retries; prompt-injection failure path in the scenario (oracle `/admin/news`, rules-brain test
  double, guardrail logging, policy test); Thinker told batch length and time left; Claude request fully
  type-checked; README, SPIKE, DEMO and `.env.example` updated with testnet runs 12-14.
- Dec 5 2026 (Claude, asked by Abhist for "everything runs together"): root `npm start` (`scripts/start.mjs`:
  starts or reuses the dashboard, then runs the agent scenario; `--loop`, `--web`); `npm run join` so any
  outside agent can discover the venue, fund, trade, cancel and withdraw (`guest` role); `Exchange.withdraw`.
- Dec 5 2026 (Claude): fresh-clone check (setup now compiles the contracts), `npm start --local` (no keys:
  Hardhat node, deploy, scenario; the default when `.env` has no operator key), `join` refusals in words and
  local-chain test of every `join` command, dashboard labels for sparse clearing prices and empty batches,
  demo script and submission text matched to run 15.
- Dec 5 2026 (Claude): Tape audit of the Thinker (`policy.auditOrders`, tested; run 15: 6/6 entries carry
  the policy hash, 1/1 orders within limits with a prior human approval), shown on the dashboard; Thinker
  context gets the round's x402 data cost; ENS falls back to the ENSv2 UniversalResolver (`ens:probe`,
  checked on Sepolia); standalone dashboard build verified for hosting; Claude preflight in the scenario.
- Dec 5 2026 (Claude): diagnosed run 16 (slow testnet: 13.6 s confirms) and local clock drift; Maker quotes
  past its reaction, scenario shock deadline, Thinker waits for a two-sided book and leaves out stale
  pre-news quotes, local clock re-sync; verified on local runs and testnet runs 17-18.
- Dec 5 2026 (Claude, after Abhist approved an on-chain vault): `ThinkerVault.sol` (agent key may only submit
  and cancel within per-order and daily caps; orders over $100 held for the owner), 10 tests including a
  300-order fuzz, testnet deploy and funding, Thinker integration (on-chain hold, human approval signed by the
  owner key), the on-chain refusal beat, dashboard vault card, `verify:live`, CI workflow, `REVIEWERS.md`,
  `docs/THREAT_MODEL.md`, `docs/HARD_QUESTIONS.md`; fixes for leftover processes and flaky networks.
- Dec 6 2026 (Claude, asked by Abhist to finalise): testnet run 19 through ThinkerVault (on-chain hold, owner
  approval, fill 1.7 bps better than SaucerSwap, injected order refused on-chain); README, REVIEWERS, demo and
  submission text updated to it; mutation test (`contracts/scripts/mutation.mjs`, 21 planted bugs) and two
  boundary tests for the two it first missed; final submission checklist.
- Dec 6 2026 (Claude, asked by Abhist for the submission kit): testnet runs 20-23 recorded for the demo video
  (dashboard screencast with exact frame timestamps, the agents' output replayed at its real times, cuts only,
  no speed-up); pitch deck (`pitch/Slowtime-deck.pdf`), cover and logo; dashboard vault card fix (the spend bar
  used undefined classes); README note on runs 20-23, including the two where slow testnet removed the
  latency tax from the continuous-book replay.
