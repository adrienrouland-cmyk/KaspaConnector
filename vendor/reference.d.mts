// Surface des adaptateurs standard-native du bundle MIT utilisé par KaspaConnector.
import type { ExactServerConfig } from "@kaspa-x402/server";
import type { NetworkId } from "@kaspa-x402/core";
import type { Chain, Coin, ChainTransaction } from "../contracts.ts";
export type ListOptions = {
  prefix?: string;
  start?: string;
  end?: string;
  limit?: number;
};
export interface Kv {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): boolean;
  list(options?: ListOptions): Map<string, unknown>;
}
export interface Storage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(options?: ListOptions): Promise<Map<string, unknown>>;
  transaction<T>(operation: (tx: Kv) => Promise<T>): Promise<T>;
}
export const GatewayLedger: new (
  storage: Storage,
) => ExactServerConfig["store"];
export const DurableGatewayLockManager: new (
  store: ExactServerConfig["store"],
  ttlMs: number,
) => NonNullable<ExactServerConfig["lockManager"]>;
export class ScriptAddressBook {
  constructor(network: NetworkId);
}
export const NativeAddressCodec: new (
  book: ScriptAddressBook,
) => ExactServerConfig["addressCodec"];
export const VerifiedKaspaChainProvider: new (
  chain: Chain,
  book: ScriptAddressBook,
  fee: string,
) => ExactServerConfig["chainProvider"];
export const VerifiedExactTransactionVerifier: new (
  chain: Chain,
) => NonNullable<ExactServerConfig["exactTransactionVerifier"]>;
export const VerifiedExactSettlementReconciler: new (
  chain: Chain,
) => NonNullable<ExactServerConfig["exactSettlementReconciler"]>;
export function addressForScriptPublicKey(
  script: string,
  network: NetworkId,
): string;
export function scriptPublicKeyForAddress(
  address: string,
  network: NetworkId,
): string;
export interface KaspaRestClient extends Chain {}
export class KaspaRestClient {
  constructor(
    url: string,
    options?: { timeoutMs?: number; acceptanceTimeoutMs?: number },
  );
  health(): Promise<{ ok: true; networkName: string; virtualDaaScore: string }>;
  getTransaction(id: string): Promise<ChainTransaction | null>;
  getUtxosForAddress(address: string): Promise<Coin[]>;
}
