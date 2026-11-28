import type { DatabaseSync } from "node:sqlite";
import type { AcceptedTransactionEvidence } from "@kaspa-x402/core";
import type { Chain, Coin, ChainTransaction } from "./contracts.ts";
import { randomBytes } from "node:crypto";
import {
  addressForScriptPublicKey,
  scriptPublicKeyForAddress,
} from "./vendor/reference.mjs";
export const NETWORK = "kaspa:testnet-10";
const hash = () => randomBytes(32).toString("hex");

// Remplace uniquement les lectures et écritures de chaîne. Le SDK conserve
// son vérificateur cryptographique, sa réservation et son contrôle de finalité.
export class SimulatedChain implements Chain {
  readonly db: DatabaseSync;
  readonly network = NETWORK;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  fund(address: string): Coin {
    const script = scriptPublicKeyForAddress(address, NETWORK);
    const id = hash(),
      amount = "100000000";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO simCoins(txid,address,amount,script) VALUES(?,?,?,?)",
        )
        .run(id, address, amount, script);
      this.save({
        transaction_id: id,
        is_accepted: true,
        outputs: [{ index: 0, amount, script_public_key: script }],
      });
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return {
      outpoint: { txid: id, index: 0 },
      amount,
      scriptPublicKey: script,
    };
  }
  save(record: ChainTransaction) {
    this.db
      .prepare("INSERT INTO simTx VALUES(?,?)")
      .run(record.transaction_id, JSON.stringify(record));
  }
  getTransaction(id: string): ChainTransaction | null {
    const row = this.db.prepare("SELECT record FROM simTx WHERE id=?").get(id);
    return row ? JSON.parse(String(row.record)) : null;
  }
  getUtxosForAddress(address: string): Coin[] {
    return this.db
      .prepare("SELECT * FROM simCoins WHERE address=? AND spent=0")
      .all(address)
      .map((c) => ({
        outpoint: { txid: String(c.txid), index: 0 },
        amount: String(c.amount),
        scriptPublicKey: String(c.script),
      }));
  }
  submitTransaction(serialized: string) {
    const tx: {
      id: string;
      inputs: {
        previousOutpoint: { transactionId: string; index: number };
        signatureScript: string;
        sequence: string;
        sigOpCount: number;
      }[];
      outputs: { value: string; scriptPublicKey: string }[];
    } = JSON.parse(serialized);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const inputs = tx.inputs.map((i) => {
        const op = i.previousOutpoint;
        if (
          op.index !== 0 ||
          !this.db
            .prepare("UPDATE simCoins SET spent=1 WHERE txid=? AND spent=0")
            .run(op.transactionId).changes
        )
          throw Error("Entrée simulée dépensée");
        return {
          previous_outpoint_hash: op.transactionId,
          previous_outpoint_index: op.index,
          signature_script: i.signatureScript,
          sequence: i.sequence,
          sig_op_count: i.sigOpCount,
        };
      });
      this.save({
        transaction_id: tx.id,
        version: 0,
        is_accepted: true,
        inputs,
        outputs: tx.outputs.map((o, index) => ({
          index,
          amount: o.value,
          script_public_key: o.scriptPublicKey,
          script_public_key_address: addressForScriptPublicKey(
            o.scriptPublicKey,
            NETWORK,
          ),
        })),
      });
      this.db.exec("COMMIT");
      return tx.id;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  waitForTransactionAccepted(tx: { id: string }) {
    return this.getTransaction(tx.id);
  }
  acceptedTransactionEvidence(id: string): AcceptedTransactionEvidence {
    if (!this.getTransaction(id)?.is_accepted)
      throw Error("Transaction simulée absente");
    return {
      status: "accepted",
      transactionId: id,
      acceptingBlockHash: "a1".repeat(32),
      acceptingBlockBlueScore: "1000",
      confirmationCount: 1,
      checkpoint: {
        blockHash: "a1".repeat(32),
        blueScore: "1000",
        daaScore: "1000",
      },
    };
  }
}
