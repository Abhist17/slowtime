# Spike — Dec 4, go/no-go by early afternoon IST

Record each result with a HashScan or Etherscan link. If a spike fails, write what failed and use the
fallback; don't sink more than 45 minutes into any one.

| # | Question | How | Pass looks like | Fallback | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | Does Belltower ring by itself? (another team ran a self-rescheduling contract on testnet, so expect PASS) | `deploy.ts` then `spike-belltower.ts` on `hederaTestnet` | Two batches clear with no tx from us after placing orders | Keep `tick()` public; a 10-line poker script calls it every batch; say so in the README | **PASS (Dec 5).** Exchange [0x6c1C…6908](https://hashscan.io/testnet/contract/0x6c1CD7c741A591c090c3a4E72779075A9Ea66908). Batch 7: two crossing orders cleared at one price by a tick the contract scheduled itself ([tick](https://hashscan.io/testnet/transaction/1796414477.019687358)). Then a self-rebooking chain: each scheduled tick books the next, batches 26→29 ([1](https://hashscan.io/testnet/transaction/1796414667.040343463), [2](https://hashscan.io/testnet/transaction/1796414677.239805104), [3](https://hashscan.io/testnet/transaction/1796414687.074830208), [4](https://hashscan.io/testnet/transaction/1796414697.049202205)). Ticks fire ~1 s before the booked second (`Ticked 476` for `477`), absorbed by `CLOCK_SLACK`. Measured: an order that books the bell used 1.60M gas, one that doesn't 0.22M. Script bug found: `currentBatch()` via the relay trails consensus ~2 s, so read the batch id from `OrderPlaced`. |
| 2 | Can the exchange hold HTS tokens? | Create `sHBAR` (8 dp) and `sUSD` (6 dp) with `@hashgraph/sdk`, redeploy with `BASE_TOKEN`/`QUOTE_TOKEN`, call `associateTokens()`, deposit | Deposit and withdraw both work | Stay on the faucet ERC-20s (already deployed by default) | **Cut Dec 5**: faucet ERC-20s, HTS adds no judging value |
| 3 | Does x402 settle on `hedera:testnet`? | Minimal `@x402/hedera` server and client, one paid GET via a public facilitator (x402.org or Blocky402) | 200 response and a transfer on HashScan | Self-run facilitator using the reference package | **PASS (Dec 5)** with the public x402.org facilitator (fee payer 0.0.9185802). Thinker 0.0.11734088 paid oracle 0.0.11734089 0.01 HBAR for `/news`: [transfer](https://hashscan.io/testnet/transactionsById/0.0.9185802-1796414761-348546832), 200 in 2.1 s. Gotcha: x402 client spend controls allow only default assets (USDC); HBAR needs `spendControls.allowedAssets` with a per-payment cap (we cap at 0.02 HBAR). In-process facilitator (`X402_FACILITATOR_URL=self`) kept as fallback. |
| 4 | Can agents carry ENS names? | Register `slowtime.eth` on Sepolia (app.ens.domains), add subnames `thinker`, `maker`, `sniper` with text records `hedera-account` and `agent-endpoint`; read them with viem | `getEnsText` returns the records | One parent name only, records on it | |

Notes:
- Fund the exchange with ~20 testnet HBAR (deploy does this). Watch for `TickScheduleFailed` events.
- Expect ~1.41M gas per `scheduleCall`; the spike sets explicit gas limits from `needsBell()`.
- If the tick runs but nothing clears, it fired early (timestamp ~2 s before the batch end): it should
  re-book itself. Check for a second `TickScheduled` event.
- If scheduling fails, check the contract's HBAR balance first (~3 HBAR per tick at 3.5M gas).
- Check the ENS agent text-record names (ENSIP-25/26) against the current spec before writing them.
