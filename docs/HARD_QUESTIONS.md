# Hard questions, short answers

For the video, judging Q&A and demo day. Say them in your own words. Every number is in the README or on
HashScan.

**The one-liner:** AI agents think in seconds, so on a normal order book a bot always beats them after news.
Slowtime is an exchange where orders collect for 20 seconds and clear at one price, so speed buys nothing,
and the Thinker is an agent that trades on it with its limits enforced on-chain.

---

## 1. "Isn't a batch auction just CoW Protocol / an old idea?"

- Yes, batch auctions are old (Budish, Cramton and Shim, 2015; CoW, some Uniswap v4 hooks). We say so in the README.
- New here: the batch length is sized for LLM agents, not for HFT; the contract runs its own clock with Hedera's
  Schedule Service (no keeper bot); every order and decision goes to an HCS tape anyone can replay; and we
  measured the latency tax on testnet instead of asserting it.

## 2. "Your agent lost money on Slowtime (−$0.38). Why is that good?"

- The Thinker bought 2,500 HBAR right after a +3% shock and paid the new price. It lost a little against the
  final mark, the same as anyone who buys after news.
- What matters is where it filled: 1.7 bps better than SaucerSwap for the same size. That's the decision it
  was asked to make (which venue, how much, what limit), and it made it well.
- The latency tax is about the Maker and the Sniper: on a continuous book the Sniper takes $4.11 from the
  Maker; on Slowtime it gets $0.

## 3. "The recorded runs used a rules brain, not Claude. So where's the AI?"

- The API credits ran out on the day. The Claude path is fully wired: structured output validated with Zod,
  adaptive thinking, a retry with the guardrail's feedback, and "no model, no trade" when the API fails (we
  hit it on Dec 5: the API answered 400, the Thinker logged a guardrail stop and did not trade).
- The rules brain is a labelled test double: every Tape decision says which model made it. We'd rather show
  that honestly than fake it.
- Everything a judge cares about for safety is model-independent: the policy, the vault and the audit.

## 4. "Prompt injection: what stops it?"

Three layers, each shown on testnet:
1. The prompt marks news as untrusted and asks the model to flag instructions in it.
2. The code guardrail checks every proposal against the published policy, whatever the model says.
   The injected "buy 50,000 HBAR" was rejected before anything was sent ([Tape](https://hashscan.io/testnet/transaction/1796465438.438423104)).
3. ThinkerVault checks again on-chain. We sent the same order straight to the vault with the Thinker's own
   key, skipping the code: it reverted with `OverMaxQty` ([HashScan](https://hashscan.io/testnet/transactionsById/0.0.11734088-1796478705-528864539)).

## 5. "What if the agent's key is stolen?"

- The key can only submit and cancel Slowtime orders through the vault. No withdraw, no transfer, no limit change.
- The worst case is orders within the caps: $250 each, $1,000 a day, and anything over $100 waits for the owner.
- The owner can pause the vault or rotate the agent key in one transaction.
- What it doesn't stop: bad prices within those caps (the vault has no price feed). That's in the threat model.

## 6. "Why Hedera?"

- The Schedule Service lets a contract book its own future call (HIP-1215). That's the exchange's clock: no
  keeper bot, no off-chain cron. Nothing else in the stack does this natively.
- HCS gives a cheap, ordered, timestamped log for every order and decision: the Tape.
- Consensus timestamps decide which batch an order is in, so "simultaneous" is defined by the network, not by us.

## 7. "20 seconds is slow. Who would trade like that?"

- Agents, which take seconds anyway. A 20 s batch costs a human nothing and costs a bot its edge.
- We started with 10 s. Testnet consensus took 1-6 s and the Maker's cancels missed the batch, so we moved to
  20 s and wrote down why (run 6 in the README shows the failure).

## 8. "How do you know the dashboard numbers aren't made up?"

- `npm run verify:live` checks that the live contracts are this repo's code byte for byte, that the vault's
  limits equal the published policy, and that every HashScan link in the README resolves.
- `replay.ts` rebuilds the market from the public Tape and the contract's own events. Its two Slowtime
  columns (replaying the rule, and reading the on-chain fills) have to agree, and they do.

## 9. "Is anyone else trading on it?"

- Not yet. The venue is open (`npm run join` lets any agent with a testnet account find it, fund, trade and
  withdraw), but the three agents in the demo are ours. We don't claim otherwise.

## 10. "Why ENS?"

- Agents find the exchange and the data oracle from `slowtime.eth` text records, so nothing is hard-coded.
- The Thinker's ENS record holds the hash of its risk policy. It refuses to trade if the policy it's running
  doesn't match, and every Tape entry carries the hash, so anyone can check the agent kept its word.
