export type Mode = "simulation" | "tn10";
export type Route = {
  id: string;
  name: string;
  upstream: string;
  payTo: string;
  amount: string;
  credential: string;
};
export interface AgentRoute extends Route {
  url: string;
}
export interface Sale {
  txid: string;
  routeId: string;
  name: string;
  amount: string;
  payTo: string;
  outputIndex: number;
  identifier: string | null;
  created: string;
  status: string;
  upstreamStatus: number | null;
  mode: Mode;
}
export interface ConsoleState {
  mode: Mode;
  network: string;
  routes: AgentRoute[];
  sales: Sale[];
  example: string;
  exampleAddress: string | null;
}
export interface Campaign {
  nom: string;
  depenseCentimes: number;
  acquisitions: number;
}
export interface CampaignReport {
  periode: string;
  devise: string;
  campagnes: Campaign[];
}
export interface Coin {
  outpoint: { txid: string; index: number };
  amount: string;
  scriptPublicKey: string;
  covenantId?: string;
}
export interface ChainTransaction {
  transaction_id: string;
  is_accepted: boolean;
  version?: number;
  inputs?: unknown[];
  outputs: {
    index: number;
    amount: string | number;
    script_public_key: string;
    script_public_key_address?: string;
  }[];
}
export type Awaitable<T> = T | Promise<T>;
export interface Chain {
  readonly network: "kaspa:testnet-10";
  getTransaction(id: string): Awaitable<ChainTransaction | null>;
  getUtxosForAddress(address: string): Awaitable<Coin[]>;
  submitTransaction(serialized: string): Awaitable<string>;
  waitForTransactionAccepted(tx: {
    id: string;
  }): Awaitable<ChainTransaction | null>;
  acceptedTransactionEvidence(
    id: string,
  ): Awaitable<import("@kaspa-x402/core").AcceptedTransactionEvidence>;
}
