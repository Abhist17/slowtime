# web/: the Slowtime dashboard

Next.js 16 (app router), Tailwind 4, viem. One page, dark, numbers first, everything live from public sources:

| Panel | Source |
|---|---|
| Countdown, open batch, previous batch | contract views through the Hedera JSON-RPC relay |
| Clearing price and volume per batch, Belltower ticks | `BatchCleared` / `Ticked` logs from the mirror node |
| Agents, Thinker reasoning, x402 spend, P&L, the Tape | the HCS topic (mirror node) |
| Latency-tax table | `public/latency.json`, written by `npm run replay` in `agents/` |
| Venue address, agent names, policy hash | ENS on Sepolia (`slowtime.eth` text records) when `SEPOLIA_RPC_URL` is set |

```bash
npm install
npm run dev        # http://localhost:3000 (predev snapshots the deployment + ABI into lib/venue.generated.json)
```

Reads the repo's root `.env` for `SEPOLIA_RPC_URL`, `HEDERA_RPC_URL`, `HEDERA_MIRROR_URL` (all optional). No keys.
