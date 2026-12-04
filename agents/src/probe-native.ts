/**
 * Probe: does a native ContractExecuteTransaction (Hedera SDK, no JSON-RPC relay) keep the account's EVM
 * alias as msg.sender, and how fast is it? Sends approve(exchange, 0) on the base token from the sniper.
 */
import { ContractExecuteTransaction, ContractId } from "@hiero-ledger/sdk";
import { Interface, Wallet } from "ethers";
import { TOKEN_ABI, deployment, evmKey } from "./config.ts";
import { hederaClient } from "./hedera.ts";

const dep = deployment();
const { client, accountId } = await hederaClient("sniper");
const data = new Interface(TOKEN_ABI).encodeFunctionData("approve", [dep.exchange, 7n]);
const t0 = Date.now();
const resp = await new ContractExecuteTransaction()
  .setContractId(ContractId.fromEvmAddress(0, 0, dep.base))
  .setGas(80_000)
  .setFunctionParameters(Buffer.from(data.slice(2), "hex"))
  .execute(client);
const t1 = Date.now();
const receipt = await resp.getReceipt(client);
const t2 = Date.now();
const rec = await resp.getRecord(client);
const t3 = Date.now();
const logs = rec.contractFunctionResult?.logs ?? [];
const owner = logs.length ? "0x" + Buffer.from(logs[0].topics[1]).toString("hex").slice(24) : "(no log in record)";
console.log(`sender in record: ${rec.contractFunctionResult?.senderAccountId}, evm result: ${rec.contractFunctionResult?.errorMessage || "ok"}`);
console.log(`account ${accountId}, alias ${new Wallet(evmKey("sniper")).address}`);
console.log(`msg.sender seen by the token: ${owner}`);
console.log(`status ${receipt.status}; submit ${t1 - t0} ms, receipt ${t2 - t1} ms, record ${t3 - t2} ms; consensus ${rec.consensusTimestamp}`);
console.log(`https://hashscan.io/testnet/transactionsById/${resp.transactionId.toString().replace("@", "-").replace(/\.(\d+)$/, "-$1")}`);
// which address got the allowance? (= msg.sender inside the EVM)
const { JsonRpcProvider, Contract } = await import("ethers");
const { RPC_URL } = await import("./config.ts");
await new Promise((r) => setTimeout(r, 4000));
const tok = new Contract(dep.base, TOKEN_ABI, new JsonRpcProvider(RPC_URL));
const alias = new Wallet(evmKey("sniper")).address;
const longZero = "0x" + BigInt(accountId.split(".")[2]).toString(16).padStart(40, "0");
console.log(`allowance(alias)     = ${await tok.allowance(alias, dep.exchange)}`);
console.log(`allowance(long-zero) = ${await tok.allowance(longZero, dep.exchange)}`);
process.exit(0);
