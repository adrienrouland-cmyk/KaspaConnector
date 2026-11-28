import type { ExactV0ReferenceTransaction } from "@kaspa-x402/covenant";
import type { DirectModeClientOptions } from "@kaspa-x402/client";
import type {
  Coin,
  Mode,
  Awaitable,
  AgentRoute,
  CampaignReport,
} from "./contracts.ts";
import { randomUUID } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { DirectModeClient, MemoryChannelStore } from "@kaspa-x402/client";
import {
  calculateKaspaStorageMass,
  exactV0TransactionId,
  exactV0SchnorrSignatureEvidence,
} from "@kaspa-x402/covenant";
import {
  exactRequestAuthorizationDigest,
  encodePaymentSignatureHeader,
  decodePaymentResponseHeader,
} from "@kaspa-x402/core";
import {
  addressForScriptPublicKey,
  scriptPublicKeyForAddress,
} from "./vendor/reference.mjs";
import { NETWORK } from "./simulator.ts";

type SelectCoin = (amount: string) => Awaitable<Coin>;
type Fund = (address: string) => Awaitable<Coin>;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const BUDGET = "25000000";
function singleInputFunding(
  key: Uint8Array,
  selectCoin: SelectCoin,
  address: string,
  fee: bigint,
): DirectModeClientOptions["fundingProvider"] {
  const publicKey = hex(schnorr.getPublicKey(key));
  const sign = (digest: string) =>
    hex(schnorr.sign(Buffer.from(digest, "hex"), key));
  return {
    networkId: NETWORK,
    sourceKind: "hot-wallet",
    getPublicIdentity: async () => ({ address, publicKey }),
    async sendTransaction() {
      throw Error(
        "La diffusion du profil standard-native est assurée par le serveur marchand.",
      );
    },
    async finalizeExactPaymentAttempt() {},
    async payExactTransaction(req) {
      const coin = await selectCoin(req.amount);
      if (BigInt(coin.amount) <= BigInt(req.amount) + fee)
        throw Error("Entrée de financement insuffisante.");
      const input = {
        previousOutpoint: coin.outpoint,
        sequence: "0",
        sigOpCount: 1,
        signatureScript: "41" + "00".repeat(64) + "01",
        utxo: { amount: coin.amount, scriptPublicKey: coin.scriptPublicKey },
      };
      const tx: ExactV0ReferenceTransaction = {
        version: 0,
        lockTime: "0",
        subnetworkId: "00".repeat(20),
        gas: "0",
        payload: "",
        inputs: [input],
        outputs: [
          { amount: req.amount, scriptPublicKey: req.payToScriptPublicKey },
          {
            amount: (BigInt(coin.amount) - BigInt(req.amount) - fee).toString(),
            scriptPublicKey: coin.scriptPublicKey,
          },
        ],
      };
      tx.storageMass = calculateKaspaStorageMass({
        inputs: [input.utxo],
        outputs: tx.outputs,
      }).toString();
      if (BigInt(tx.storageMass) > 100000n)
        throw Error("Masse de stockage trop élevée pour cet appel.");
      input.signatureScript =
        "41" + sign(exactV0SchnorrSignatureEvidence(tx, 0).digest) + "01";
      const transactionId = exactV0TransactionId(tx);
      const digest = exactRequestAuthorizationDigest({
        ...req,
        transactionId,
        inputIndex: 0,
        paymentOutputIndex: 0,
        expiresAt: req.authorizationExpiresAt,
      });
      const wire = {
        ...tx,
        id: transactionId,
        inputs: [
          {
            ...input,
            previousOutpoint: { transactionId: coin.outpoint.txid, index: 0 },
          },
        ],
        outputs: tx.outputs.map((o) => ({
          value: o.amount,
          scriptPublicKey: o.scriptPublicKey,
        })),
      };
      return {
        transaction: JSON.stringify(wire),
        transactionId,
        transactionEncoding: "kaspa-sdk-safe-json-v2.0.0",
        paymentOutputIndex: 0,
        authorization: {
          version: "kaspa-x402-exact-request-authorization-v2",
          inputIndex: 0,
          expiresAt: req.authorizationExpiresAt,
          digest,
          signature: sign(digest),
        },
        inputOutpoints: [coin.outpoint],
        payerAddress: address,
        fundingSource: "hot-wallet",
      };
    },
  };
}

export function payerAddress(key: Uint8Array) {
  return addressForScriptPublicKey(
    "000020" + hex(schnorr.getPublicKey(key)) + "ac",
    NETWORK,
  );
}

export async function preparePurchase({
  url,
  payTo,
  key,
  selectCoin,
  mode,
  fee,
  identifier,
}: {
  url: string;
  payTo: string;
  key: Uint8Array;
  selectCoin: SelectCoin;
  mode: Mode;
  fee: bigint;
  identifier: string;
}) {
  const quote = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (quote.status !== 402 || quote.headers.get("x-connecteur-mode") !== mode)
    throw Error("Mode ou statut inattendu pour le devis.");
  const header = quote.headers.get("payment-required");
  if (!header) throw Error("Devis x402 manquant.");
  const client = new DirectModeClient({
    confirmationThreshold: 30,
    addressCodec: { scriptPublicKeyForAddress },
    fundingProvider: singleInputFunding(
      key,
      selectCoin,
      payerAddress(key),
      fee,
    ),
    store: new MemoryChannelStore(),
    fundingPolicy: {
      requiredSource: "hot-wallet",
      allowedOrigins: [new URL(url).origin],
      allowedExactProfiles: ["standard-native"],
      allowedPayTo: [payTo],
      maximumExactAmountSompi: BUDGET,
    },
  });
  const result = await client.createPayment(header, {
    url,
    method: "GET",
    paymentIdentifier: identifier,
  });
  if (!result.transactionId) throw Error("TXID manquant.");
  return {
    url,
    txid: result.transactionId,
    amount: result.accepted.amount,
    headers: {
      "payment-signature": encodePaymentSignatureHeader(result.paymentPayload),
    },
  };
}

export async function prepareDemo(url: string, payTo: string, fund: Fund) {
  const key = schnorr.utils.randomSecretKey();
  return preparePurchase({
    url,
    payTo,
    key,
    selectCoin: () => fund(payerAddress(key)),
    mode: "simulation",
    fee: 10000n,
    identifier: randomUUID(),
  });
}

export function decide(report: CampaignReport) {
  if (!Array.isArray(report?.campagnes))
    throw Error("Le rapport acheté ne contient pas de campagnes.");
  const ranked = report.campagnes
    .filter(
      (c) =>
        typeof c.nom === "string" &&
        Number.isSafeInteger(c.depenseCentimes) &&
        c.depenseCentimes >= 0 &&
        Number.isSafeInteger(c.acquisitions) &&
        c.acquisitions > 0,
    )
    .sort((a, b) => {
      const diff =
        BigInt(a.depenseCentimes) * BigInt(b.acquisitions) -
        BigInt(b.depenseCentimes) * BigInt(a.acquisitions);
      return diff < 0n ? -1 : diff > 0n ? 1 : a.nom.localeCompare(b.nom, "fr");
    });
  if (!ranked.length)
    throw Error(
      "Le rapport ne permet pas de calculer un coût par acquisition.",
    );
  const c = ranked[0];
  return {
    campagne: c.nom,
    depenseCentimes: c.depenseCentimes,
    acquisitions: c.acquisitions,
    decision: `Allouer la prochaine tranche à ${c.nom}. Coût observé par acquisition : ${(c.depenseCentimes / 100 / c.acquisitions).toLocaleString("fr-FR", { style: "currency", currency: "EUR" })}.`,
  };
}

export async function buyDemoReport(route: AgentRoute, fund: Fund) {
  const purchase = await prepareDemo(route.url, route.payTo, fund);
  const send = () =>
    fetch(purchase.url, {
      headers: purchase.headers,
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
  let response;
  try {
    response = await send();
  } catch {
    response = await send();
  }
  const header = response.headers.get("payment-response");
  const receipt = header ? decodePaymentResponseHeader(header) : undefined;
  if (
    !receipt?.success ||
    receipt.transaction !== purchase.txid ||
    receipt.amount !== purchase.amount ||
    receipt.network !== NETWORK
  ) {
    throw Error(
      "Règlement simulé sans reçu concordant. Consulter le journal avant un nouvel achat.",
    );
  }
  const report: CampaignReport = await response.json();
  if (!response.ok)
    throw Error(
      `Paiement simulé accepté, livraison en échec (HTTP ${response.status}). TXID ${purchase.txid}`,
    );
  return {
    mode: "simulation",
    txid: purchase.txid,
    amount: purchase.amount,
    rapport: report,
  };
}

export async function runDemo(route: AgentRoute, fund: Fund) {
  const purchase = await buyDemoReport(route, fund);
  return { ...purchase, ...decide(purchase.rapport) };
}
