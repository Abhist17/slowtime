/**
 * SPIKE 3: does x402 settle on hedera:testnet? The Thinker's account pays the oracle once for /news.
 *   (start the oracle first: npm run oracle)
 * PASS = 200 response and a settled HBAR transfer on HashScan.
 */
import { x402Client } from "@x402/core/client";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment } from "@x402/fetch";
import { PRICE_TINYBAR, env, evmKey } from "./config.ts";
import { hederaClient } from "./hedera.ts";

async function main() {
  const { accountId } = await hederaClient("thinker");
  const key = PrivateKey.fromStringECDSA(evmKey("thinker").replace(/^0x/, ""));
  const signer = createClientHederaSigner(accountId, key, { network: "hedera:testnet" });
  const client = x402Client.fromConfig({
    schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(signer) }],
    spendControls: { allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: String(PRICE_TINYBAR * 2) }] },
  });
  const pay = wrapFetchWithPayment(fetch, client);
  const url = `http://localhost:${env.oraclePort}/news`;

  const unpaid = await fetch(url);
  console.log(`unpaid GET /news → ${unpaid.status}`);
  const t0 = Date.now();
  const res = await pay(url);
  const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  const settle = header ? (decodePaymentResponseHeader(header) as any) : null;
  console.log(`paid GET /news → ${res.status} in ${Date.now() - t0} ms`);
  console.log(`settlement: ${JSON.stringify(settle)}`);
  if (settle?.transaction) console.log(`https://hashscan.io/testnet/transaction/${settle.transaction}`);
  console.log(await res.text());
  process.exit(res.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
