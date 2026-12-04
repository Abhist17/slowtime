/**
 * One-time venue setup on testnet:
 *   - create the Tape HCS topic (if TAPE_TOPIC_ID is unset) and save it to .env
 *   - top up the Belltower: the contract pays for its own scheduled ticks (~1.4 HBAR each)
 *
 *   CLOCK_TOPUP_HBAR=30 npm run setup:venue
 */
import fs from "node:fs";
import path from "node:path";
import { parseEther } from "ethers";
import { ROOT, hashscanTopic, hashscanTx } from "./config.ts";
import { Exchange } from "./exchange.ts";
import { createTopic } from "./hedera.ts";

async function main() {
  const envFile = path.join(ROOT, ".env");
  if (!process.env.TAPE_TOPIC_ID) {
    const id = await createTopic("Slowtime Tape: orders, fills, agent decisions (ETHGlobal Agentic Markets)");
    let text = fs.readFileSync(envFile, "utf8");
    text = /^TAPE_TOPIC_ID=.*$/m.test(text) ? text.replace(/^TAPE_TOPIC_ID=.*$/m, `TAPE_TOPIC_ID=${id}`) : text.trimEnd() + `\nTAPE_TOPIC_ID=${id}\n`;
    fs.writeFileSync(envFile, text);
    console.log(`Tape topic ${id} saved to .env  ${hashscanTopic(id)}`);
  } else console.log(`Tape topic ${process.env.TAPE_TOPIC_ID} already set`);

  const hbar = process.env.CLOCK_TOPUP_HBAR ?? "30";
  if (Number(hbar) > 0) {
    const x = new Exchange("operator");
    const tx = await x.wallet.sendTransaction({ to: x.address, value: parseEther(hbar), gasLimit: 50_000n }); // weibars via relay
    await tx.wait();
    const bal = await x.provider.getBalance(x.address);
    console.log(`clock topped up with ${hbar} HBAR → ${Number(bal) / 1e18} HBAR  ${hashscanTx(tx.hash)}`);
  }
}

main()
  .then(() => process.exit(0)) // the SDK client keeps sockets open
  .catch((e) => {
  console.error(e);
  process.exit(1);
});
