/**
 * One-time: create the agents' own testnet accounts from the operator account, so each agent signs its
 * own orders and Tape messages (authorship is checkable on HashScan).
 *
 *   needs in .env: HEDERA_OPERATOR_ID, HEDERA_EVM_PRIVATE_KEY (the operator's ECDSA key)
 *   writes to .env: <ROLE>_EVM_PRIVATE_KEY and <ROLE>_ACCOUNT_ID for maker, sniper, thinker, oracle
 *
 * Skips any role already set. Spends the initial balances below from the operator (testnet HBAR).
 */
import fs from "node:fs";
import path from "node:path";
import { AccountCreateTransaction, Hbar, PrivateKey } from "@hiero-ledger/sdk";
import { ROOT } from "./config.ts";
import { hederaClient } from "./hedera.ts";

const FUNDING: Record<string, number> = { maker: 60, sniper: 30, thinker: 30, oracle: 2, guest: 15 };
// `npm run setup:accounts -- guest` creates only the roles named (guest: an outside agent for `npm run join`)
const roles = process.argv.length > 2 ? process.argv.slice(2) : ["maker", "sniper", "thinker", "oracle"];

async function main() {
  const envFile = path.join(ROOT, ".env");
  let text = fs.readFileSync(envFile, "utf8");
  const { client, accountId } = await hederaClient("operator");
  console.log(`operator ${accountId}`);
  for (const role of roles) {
    const hbar = FUNDING[role];
    if (hbar === undefined) throw new Error(`unknown role ${role}: ${Object.keys(FUNDING).join(", ")}`);
    const keyVar = `${role.toUpperCase()}_EVM_PRIVATE_KEY`;
    const idVar = `${role.toUpperCase()}_ACCOUNT_ID`;
    if (process.env[keyVar] && process.env[idVar]) {
      console.log(`${role}: already set (${process.env[idVar]})`);
      continue;
    }
    const key = PrivateKey.generateECDSA();
    const tx = await new AccountCreateTransaction().setECDSAKeyWithAlias(key).setInitialBalance(new Hbar(hbar)).execute(client);
    const r = await tx.getReceipt(client);
    const id = r.accountId!.toString();
    const hex = "0x" + key.toStringRaw();
    const set = (name: string, value: string) => {
      const re = new RegExp(`^${name}=.*$`, "m");
      text = re.test(text) ? text.replace(re, `${name}=${value}`) : text.trimEnd() + `\n${name}=${value}\n`;
    };
    set(keyVar, hex);
    set(idVar, id);
    fs.writeFileSync(envFile, text);
    console.log(`${role}: ${id} funded with ${hbar} HBAR (evm ${key.publicKey.toEvmAddress()}) https://hashscan.io/testnet/account/${id}`);
  }
  client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
