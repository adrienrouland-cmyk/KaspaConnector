import { DirectModeServer } from "@kaspa-x402/server";
import {
  NativeAddressCodec,
  ScriptAddressBook,
  VerifiedKaspaChainProvider,
  VerifiedExactTransactionVerifier,
  VerifiedExactSettlementReconciler,
} from "./vendor/reference.mjs";
import { NETWORK } from "./simulator.mjs";

export function paymentServer(route, storage, chain) {
  const book = new ScriptAddressBook(NETWORK);
  return new DirectModeServer({
    network: NETWORK,
    amount: route.amount,
    payTo: route.payTo,
    exactProfile: "standard-native",
    acceptedFinality: "accepted",
    confirmationThreshold: 30,
    addressCodec: new NativeAddressCodec(book),
    store: storage.ledger,
    lockManager: storage.lockManager,
    chainProvider: new VerifiedKaspaChainProvider(chain, book, "0"),
    exactTransactionVerifier: new VerifiedExactTransactionVerifier(chain),
    exactSettlementReconciler: new VerifiedExactSettlementReconciler(chain),
    publicBoundaryPolicy: { adapterTimeoutMs: 20000 },
  });
}
