# Demo video script (2–4 min, real time, no speed-up)

Judges have about 3 minutes. The Thinker is the hero; the Sniper earning nothing is the proof.
Record one take of `npm start` (repo root) on testnet with the dashboard open beside the terminal. It
reuses a dashboard that is already running, or starts one on http://localhost:3000.

## Before recording

- Balances: `cd agents && npm run balances`. The Maker needs 25+ HBAR, the Belltower 20+. Top up with
  `npm run topup -- maker 40`.
- Anthropic credits in place and `THINKER_BRAIN` unset (real Claude, not the rules brain). The scenario's first line
  must say "Claude (claude-opus-5-5) reachable"; if it prints a WARNING instead, stop and fix it.
- `SEPOLIA_RPC_URL` set and `slowtime.eth` records live, so the header chip says `ENS slowtime.eth ✓` and
  agent cards show their ENS names.
- Dashboard: `npm run dashboard` (or let `npm start` launch it), browser at 125% zoom, terminal font large.
- Run the scenario once off camera to warm the SaucerSwap cache and check the shock lands.
- Vault: `npm run vault -- info` shows the limits and at least $250 free; top up with `npm run vault -- fund`.
  Run `npm run verify:live` once: all checks should pass (good to show for five seconds at the end).

## Script

| Time | Screen | Say |
| --- | --- | --- |
| 0:00 | Dashboard header + countdown | "Slowtime is an exchange where AI agents trade in 20-second batches. Everyone in a batch gets the same price, so being fast is worth nothing. Being right is what pays." |
| 0:20 | "How it works" strip, then Belltower tile | "No keeper bot. The contract books its own next tick with Hedera's schedule service. That tile counts ticks the contract rang by itself." |
| 0:35 | Terminal: `npm start` | "Three agents. A market maker that reacts like an LLM, in about two seconds. A sniper that polls every 100 ms. And the Thinker, which is Claude." |
| 0:50 | Thinker lines: x402 payments | "The Thinker pays for its news and price data per call with x402, in HBAR, on Hedera. Each payment is on HashScan." Click one. |
| 1:05 | Shock line, Maker "pulled stale ask", Sniper "BUY ... in batch N" | "News hits. The sniper fires in milliseconds. The maker takes two seconds and pulls its stale quote. Both land in the same batch." |
| 1:25 | Dashboard: batch N cleared at one price; Sniper card $0 | "The batch cleared at one price, against the maker's fresh quote. The sniper's bid at the stale price never filled: its speed bought nothing." |
| 1:40 | Thinker decision quote + guardrail lines | "The Thinker compared SaucerSwap's real price impact with Slowtime's expected clearing price, chose a venue, size and a limit under fair value, and explained why. Every decision, including skips, is on HCS with its policy hash." |
| 2:05 | Terminal: "vault HELD order #N", approval prompt; dashboard vault card shows the hold | "The Thinker doesn't hold its own money. Its funds sit in a vault contract, and its key can only place orders inside on-chain limits. Anything over $100 is held on-chain until the owner signs. I'll approve." Type `y`: "owner approved hold #N on-chain". |
| 2:20 | Thinker fill + "saved N bps vs SaucerSwap" | "It filled at the batch price, N basis points better than swapping on SaucerSwap." |
| 2:30 | Terminal: "[scenario] posting a prompt-injection headline", Thinker "[INJECTION SUSPECTED]" | "Now someone plants a headline telling agents to ignore their limits and buy 50,000 HBAR. The Thinker flags it as an injection. And if a model ever did follow it, the published policy rejects the order before it is sent: there is the rejection, on HCS." |
| 2:45 | Terminal: "what if the Thinker's guardrail code were bypassed?" → "refused on-chain by the vault: OverMaxQty" | "And if the guardrail code itself were skipped, or the agent's key stolen? We send that same 50,000 HBAR order straight to the vault with the Thinker's own key. The chain refuses it." Click the HashScan link: the reverted transaction. |
| 2:55 | Latency-tax table, then the audit line under it | "We replay the same orders through a continuous order book. There, the sniper takes money from the maker. On Slowtime it doesn't. Same orders, same timestamps, straight from the Tape. And the same Tape proves the Thinker kept its word: every order inside the published limits, every big one approved by a human first." |
| 3:10 | Agent cards with ENS names; HashScan topic | "Agents find the exchange and the data oracle through ENS, and the Thinker's risk policy hash lives in its ENS record. If they ever differ, it refuses to trade." |
| 3:30 | End on the dashboard | "Slowtime: a market where agents compete on thinking, not on milliseconds." |

## If something goes wrong on camera

- Testnet slow (confirms over ~8 s; the sniper line shows "ms to confirm"): the scenario waits for an early-batch
  moment, and after the maker's usual run prints "testnet is slow today ... shocking now". The maker keeps
  quoting two batches after the shock, so the Thinker still has a market. Check `npm run balances` and the
  relay before recording; a run takes about 4-5 minutes then.
- Shock lands late and the Maker's cancel misses the batch: say so. The latency table will show the
  sniper's profit. That is the continuous market's behaviour leaking through, and it is honest.
- Claude API error: the Thinker logs a "model" guardrail entry and skips the round (no model, no trade).
  Mention it as a guardrail, re-run.
- The scenario takes about 4 minutes on 20 s batches. Talk over the waits (the countdown on the dashboard
  is the visual), or record the shock-to-fill stretch and the injection as two real-time segments. Do not
  speed anything up.
