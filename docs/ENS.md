# ENS setup (Sepolia): for Abhist

What ENS does in Slowtime: agents and the dashboard find the exchange and the x402 oracle through
`slowtime.eth` text records, and the Thinker refuses to trade if its running risk policy differs from the
hash in `thinker.slowtime.eth`. Nothing about the venue is hard-coded in agents.

## Steps

1. Register `slowtime.eth` on Sepolia in the ENS app (app.ens.domains, switch to Sepolia). If the name is
   taken, pick another and set `ENS_PARENT_NAME` in `.env`.
2. Create subnames `maker`, `sniper`, `thinker`.
3. `cd agents && npm run ens:records`: it prints every record and its current value. Set them in the app.
4. Put `SEPOLIA_RPC_URL` in `.env`. Check: `npm run thinker` should print "venue from ENS slowtime.eth" and
   "policy matches ENS record"; the dashboard header should show `ENS slowtime.eth ✓`.

## Things checked on Dec 5 (docs.ens.domains/learn/deployments)

- Sepolia runs **ENSv2** now: `.eth` registrations go through the ENSv2 ETHRegistrar and are paid in an
  ERC-20 (USDC or DAI), not ETH. The legacy ENSv1 controller no longer takes new registrations. Use the ENS
  app rather than a script.
- Resolution: agents and the dashboard use viem's `getEnsText` / `getEnsAddress` (universal resolver). After
  registering, run step 4's check. If an ENSv2 name doesn't resolve, pass the ENSv2 UniversalResolver
  (`0x24e1d8e068620b647ca097f961a61055f4f42d72` per the deployments page) as `universalResolverAddress`.
- Changing the Thinker's policy (`agents/src/policy.ts`) changes its hash: update `slowtime-policy` too, or
  the Thinker will (correctly) refuse to trade.
