import type { Coin, Chain } from "./contracts.ts";
// Client séparé du serveur marchand. Une mission persistée correspond à un achat.
import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { decodePaymentResponseHeader } from "@kaspa-x402/core";
import {
  KaspaRestClient,
  scriptPublicKeyForAddress,
} from "./vendor/reference.mjs";
import { NETWORK } from "./simulator.ts";
import { decide, payerAddress, preparePurchase } from "./agent.ts";

type Order = {
  url: string;
  payTo: string;
  txid: string;
  amount: string;
  proof: string;
  result: string | null;
};
type LiveResult = {
  mode: "tn10";
  mission: string;
  txid: string;
  amount: string;
  status: number;
  rapport: unknown;
  analyse?: string;
} & Partial<ReturnType<typeof decide>>;

export function walletFolder(stateRoot: string) {
  const previousFolder = join(stateRoot, "comptoir-tn10");
  // Un achat déjà signé doit toujours être repris avec son justificatif initial.
  return existsSync(join(previousFolder, "achats.sqlite"))
    ? previousFolder
    : join(stateRoot, "kaspaconnector-tn10");
}

export function selectCoin(
  coins: Coin[],
  occupied: Set<string>,
  script: string,
  amount: string,
  fee: bigint,
) {
  const minimum = BigInt(amount) + fee + 25000000n;
  const candidates = coins.filter(
    (c) =>
      !c.covenantId &&
      c.scriptPublicKey === script &&
      BigInt(c.amount) >= minimum &&
      !occupied.has(c.outpoint.txid + ":" + c.outpoint.index),
  );
  candidates.sort((a, b) =>
    BigInt(a.amount) < BigInt(b.amount)
      ? -1
      : BigInt(a.amount) > BigInt(b.amount)
        ? 1
        : 0,
  );
  if (!candidates.length)
    throw Error(
      "Aucune sortie P2PK disponible ne couvre le prix, les frais et 0,25 TKAS de monnaie.",
    );
  return candidates[0];
}

export async function liveMission({
  url,
  payTo,
  mission,
  key,
  folder,
  rest,
}: {
  url: string;
  payTo: string;
  mission: string;
  key: Uint8Array;
  folder: string;
  rest: Pick<Chain, "getTransaction" | "getUtxosForAddress"> & {
    health(): unknown;
  };
}): Promise<LiveResult> {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(mission))
    throw Error("Référence de mission invalide.");
  scriptPublicKeyForAddress(payTo, NETWORK);
  const payer = payerAddress(key);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(folder, "achats.sqlite"));
  db.exec(`PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS achats(
    payer TEXT, mission TEXT, url TEXT, payTo TEXT, txid TEXT UNIQUE, amount TEXT, proof TEXT, coin TEXT, result TEXT,
    PRIMARY KEY(payer,mission), UNIQUE(payer,coin))`);
  try {
    db.exec("BEGIN IMMEDIATE");
    let order = db
      .prepare("SELECT * FROM achats WHERE payer=? AND mission=?")
      .get(payer, mission) as Order | undefined;
    if (order && (order.url !== url || order.payTo !== payTo))
      throw Error("Cette mission est liée à une autre route ou adresse.");
    if (!order) {
      const pending = db
        .prepare("SELECT mission FROM achats WHERE payer=? AND result IS NULL")
        .get(payer);
      if (pending)
        throw Error(
          "Achat à rapprocher avant un nouveau paiement : " + pending.mission,
        );
      await rest.health();
      const occupied = new Set(
        db
          .prepare("SELECT coin FROM achats WHERE payer=?")
          .all(payer)
          .map((r) => String(r.coin)),
      );
      let selected: Coin | undefined;
      const fee = 100000n;
      const purchase = await preparePurchase({
        url,
        payTo,
        key,
        mode: "tn10",
        fee,
        identifier: randomUUID(),
        selectCoin: async (amount) => {
          selected = selectCoin(
            await rest.getUtxosForAddress(payer),
            occupied,
            scriptPublicKeyForAddress(payer, NETWORK),
            amount,
            fee,
          );
          return selected;
        },
      });
      if (!selected) throw Error("Entrée de financement absente.");
      order = {
        ...purchase,
        payTo,
        result: null,
        proof: purchase.headers["payment-signature"],
      };
      db.prepare("INSERT INTO achats VALUES(?,?,?,?,?,?,?,?,NULL)").run(
        payer,
        mission,
        url,
        payTo,
        order.txid,
        order.amount,
        order.proof,
        selected.outpoint.txid + ":" + selected.outpoint.index,
      );
    }
    db.exec("COMMIT"); // Aucun justificatif n’a quitté le client avant ce point.
    if (order.result) return JSON.parse(order.result);
    const response = await fetch(url, {
      headers: { "payment-signature": order.proof },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    const header = response.headers.get("payment-response");
    const receipt = header ? decodePaymentResponseHeader(header) : undefined;
    if (
      !receipt?.success ||
      receipt.transaction !== order.txid ||
      receipt.amount !== order.amount ||
      receipt.network !== NETWORK
    )
      throw Error(
        "Règlement incertain pour " +
          order.txid +
          ". Reprendre la même mission.",
      );
    const observation = await rest.getTransaction(order.txid);
    const output = observation?.outputs?.find((o) => o.index === 0);
    if (
      !observation?.is_accepted ||
      String(output?.amount) !== order.amount ||
      output?.script_public_key_address !== payTo
    )
      throw Error(
        "Sortie non corroborée par l’indexeur TN10. Reprendre la même mission.",
      );
    const report = await response.json();
    const result: LiveResult = {
      mode: "tn10",
      mission,
      txid: order.txid,
      amount: order.amount,
      status: response.status,
      rapport: report,
    };
    if (response.ok) {
      try {
        Object.assign(result, decide(report));
      } catch (e) {
        result.analyse = e instanceof Error ? e.message : String(e);
      }
    }
    db.prepare("UPDATE achats SET result=? WHERE payer=? AND mission=?").run(
      JSON.stringify(result),
      payer,
      mission,
    );
    return result;
  } finally {
    db.close();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [url, payTo, mission] = process.argv.slice(2);
  if (!url || !payTo || !mission || !process.env.KASPA_TEST_KEY_FILE)
    throw Error(
      "Arguments : URL locale, adresse marchande, référence de mission. Définir KASPA_TEST_KEY_FILE.",
    );
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    endpoint.username ||
    endpoint.password ||
    !/^\/r\/[a-f0-9]{18}$/.test(endpoint.pathname) ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error("URL de route locale attendue.");
  const keyPath = realpathSync(process.env.KASPA_TEST_KEY_FILE);
  const project = dirname(fileURLToPath(import.meta.url));
  if (
    keyPath.startsWith(project + sep) ||
    !statSync(keyPath).isFile() ||
    statSync(keyPath).mode & 0o077
  )
    throw Error("Utiliser un fichier privé (0600) hors du projet.");
  const raw = readFileSync(keyPath, "utf8").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw))
    throw Error("Clé TN10 Schnorr de test requise dans le fichier.");
  const folder = walletFolder(join(homedir(), ".local", "state"));
  const result = await liveMission({
    url,
    payTo,
    mission,
    key: Buffer.from(raw, "hex"),
    folder,
    rest: new KaspaRestClient("https://api-tn10.kaspa.org"),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status >= 400) process.exitCode = 1;
}
