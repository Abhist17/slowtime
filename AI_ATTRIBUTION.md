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
- Dec 5 2026 (Claude): past-winner research (`docs/WINNING.md`), revised plan in `KICKOFF.md`; Hardhat loads the
  root `.env`; `agents/` first version: config, exchange wrapper, batch clock, SaucerSwap/mirror price feed,
  HCS Tape, x402 oracle (in-process facilitator), Maker, Sniper, Thinker (Claude + policy guardrails +
  human approval + ENS policy check), fallback bell, account setup, replay, scenario runner.
