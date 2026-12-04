/**
 * Move testnet HBAR from the operator to an agent or to the Belltower (the contract pays its own ticks).
 *   npm run topup -- maker 60      npm run topup -- clock 30
 */
import { Wallet, parseEther } from "ethers";
import { deployment, evmKey, hashscanTx, type Role } from "./config.ts";
import { Exchange } from "./exchange.ts";

const [who, amount] = process.argv.slice(2);
if (!who || !(Number(amount) > 0)) throw new Error("usage: npm run topup -- <maker|sniper|thinker|oracle|clock> <hbar>");
const to = who === "clock" ? deployment().exchange : new Wallet(evmKey(who as Role)).address;
const x = new Exchange("operator");
const tx = await x.wallet.sendTransaction({ to, value: parseEther(amount), gasLimit: 50_000n }); // weibars via the relay
await tx.wait();
console.log(`${who} +${amount} HBAR → ${(Number(await x.provider.getBalance(to)) / 1e18).toFixed(2)} HBAR  ${hashscanTx(tx.hash)}`);
process.exit(0);
