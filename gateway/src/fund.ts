/**
 * Top up one of our own testnet accounts: npm run fund -- <to address> <CCD>
 * Sends a plain CCD transfer from the account in FUND_KEY_FILE. At most 5000 CCD per run, and only to an address
 * given on the command line; shows both balances before sending and waits for finalization.
 */
import { AccountAddress, AccountTransactionType, CcdAmount, TransactionExpiry, TransactionHash, signTransaction, type AccountTransaction } from "@concordium/web-sdk";
import { env, loadAccount } from "./config.js";
import { createGrpc } from "./grpc.js";
import { txLink } from "./network.js";
import { isMain } from "./is-main.js";

const MAX_CCD = 5000;

async function main() {
  const [to, ccdIn] = process.argv.slice(2);
  if (!to || !ccdIn) throw new Error("usage: npm run fund -- <to address> <CCD>   (sender: FUND_KEY_FILE)");
  const ccd = Number(ccdIn);
  if (!Number.isFinite(ccd) || ccd <= 0 || ccd > MAX_CCD) throw new Error(`CCD must be between 0 and ${MAX_CCD}`);
  const dest = AccountAddress.fromBase58(to);
  const from = loadAccount(env("FUND_KEY_FILE"));
  if (from.address === to) throw new Error("sender and receiver are the same account");
  const grpc = createGrpc();
  const bal = async (a: AccountAddress.Type) => Number((await grpc.getAccountInfo(a)).accountAvailableBalance.microCcdAmount) / 1e6;
  console.log(`from ${from.address}  ${await bal(from.accountAddress)} CCD\nto   ${to}  ${await bal(dest)} CCD\nsending ${ccd} CCD…`);
  const nonce = (await grpc.getNextAccountNonce(from.accountAddress)).nonce;
  const tx: AccountTransaction = {
    type: AccountTransactionType.Transfer,
    header: { sender: from.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) },
    payload: { amount: CcdAmount.fromMicroCcd(BigInt(Math.round(ccd * 1e6))), toAddress: dest },
  };
  const hash = await grpc.sendAccountTransaction(tx, await signTransaction(tx, from.signer));
  const hex = TransactionHash.toHexString(hash);
  console.log(`tx ${txLink(hex)}`);
  const s = (await grpc.waitForTransactionFinalization(hash, 180_000)).summary as any;
  if (s.transactionType === "failed" || s.rejectReason) throw new Error(`transfer rejected: ${JSON.stringify(s.rejectReason ?? s.failedTransactionType)}`);
  console.log(`done. ${to} now has ${await bal(dest)} CCD`);
}

if (isMain(import.meta.url)) main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
