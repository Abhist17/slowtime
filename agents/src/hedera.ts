/**
 * Native Hedera helpers (HCS, accounts). Uses @hiero-ledger/sdk, the same SDK instance @x402/hedera uses.
 */
import { AccountId, Client, PrivateKey, TopicCreateTransaction, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import { Wallet } from "ethers";
import { IS_HEDERA, MIRROR_URL, evmKey, type Role } from "./config.ts";

/** Resolve a Hedera account id (0.0.x) from an EVM address via the mirror node. */
export async function accountIdForEvm(evmAddress: string): Promise<string> {
  const res = await fetch(`${MIRROR_URL}/api/v1/accounts/${evmAddress}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`mirror: no account for ${evmAddress} (${res.status})`);
  return ((await res.json()) as any).account;
}

const clients = new Map<Role, { client: Client; accountId: string; key: PrivateKey }>();

/** An SDK client that pays with this role's own account (so HCS messages are signed by the agent). */
export async function hederaClient(role: Role) {
  if (!IS_HEDERA) throw new Error("hederaClient: not on Hedera");
  const hit = clients.get(role);
  if (hit) return hit;
  const hex = evmKey(role);
  const key = PrivateKey.fromStringECDSA(hex.replace(/^0x/, ""));
  const explicit = role === "operator" ? process.env.HEDERA_OPERATOR_ID : process.env[`${role.toUpperCase()}_ACCOUNT_ID`];
  const accountId = explicit && explicit !== "0.0." ? explicit : await accountIdForEvm(new Wallet(hex).address);
  const client = Client.forTestnet().setOperator(AccountId.fromString(accountId), key);
  const entry = { client, accountId, key };
  clients.set(role, entry);
  return entry;
}

export async function createTopic(memo: string): Promise<string> {
  const { client } = await hederaClient("operator");
  const r = await (await new TopicCreateTransaction().setTopicMemo(memo).execute(client)).getReceipt(client);
  return r.topicId!.toString();
}

/** Submit without waiting for consensus (fast path). Returns the transaction id. */
export async function submitMessage(role: Role, topicId: string, message: string): Promise<string> {
  const { client } = await hederaClient(role);
  const resp = await new TopicMessageSubmitTransaction({ topicId, message }).setMaxChunks(1).execute(client);
  return resp.transactionId.toString();
}
