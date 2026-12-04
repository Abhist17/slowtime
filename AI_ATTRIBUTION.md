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
