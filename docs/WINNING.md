# What wins (research, Dec 4–5 2026)

Sources: another entrant's public research repo (redwing-381/hackathon-kit: Agentic Markets sponsor notes,
Dec 2 Hedera workshop notes, ~80 Hedera winners of 2026) and the competing entry rahmatnurli2001/agentpay-hedera.
ethglobal.com blocks automated reads, so the official prize page was not read directly. Check it by hand.

## Judging
- ETHGlobal: Technicality, Originality, Practicality, Usability, WOW. Top ~20% advance to 7-min live judging.
- Smartest DeFi Agent: how smart and useful the agent's decisions are, not profit. Needs one DeFi action
  (trade, order, deposit, repayment, vote) on Hedera. Extra: guardrails (limits, human approval), HCS decision
  audit trail, pays for its own data via x402.
- Workshop (Dec 2): the judge wants novelty, "not a reskin of something old, and not a port from another chain".
- Most Profitable: revenue must come from counterparties other than the builder; judges check related accounts.
  Paper trades are detectable.

## Patterns among Hedera winners (2026)
- A Hedera-native service does core work (Dead Men Tell Tales: schedule as its clock; Rialto: 13 HIP-1215 calls unattended).
- Failure paths shown: denied/rejected/expired paths in 19 of 34 readable winner READMEs.
- HashScan links in 22 of 34. Winners copied the prize text into a checklist, including "Not built" rows.
- Hedera DeFi wins are rare (2 of 36 DeFi winners across sponsors) and carry Hedera's own mechanism.
- Crowded: agent spending-policy/mandate projects, generic x402 agents (the competing entry is one).
- No past winner is a batch-auction venue for agents. Closest: Pastel (per-item auctions on HCS), Facture.
- PolyAgents committed its policy hash on ENS; ENS winners showed denied writes.

## What Slowtime does about it
See the "Revised plan" section in `KICKOFF.md`.
