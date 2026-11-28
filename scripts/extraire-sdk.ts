// Reconstruit les deux composants privés depuis un checkout officiel v1.0.1.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
const root = resolve(process.argv[2]);
if (
  execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim() !== "56221913531bcb8367a900d28ed24c62d50591a1"
)
  throw Error("Commit de référence différent de v1.0.1");
await build({
  stdin: {
    contents: `
    export { GatewayLedger, DurableGatewayLockManager } from './packages/demo-gateway/src/state.ts';
    export { KaspaRestClient, VerifiedExactTransactionVerifier, VerifiedExactSettlementReconciler, VerifiedKaspaChainProvider, NativeAddressCodec, ScriptAddressBook } from './protocol/packages/adapters/src/adapters.ts';
    export { addressForScriptPublicKey, scriptPublicKeyForAddress } from './protocol/packages/adapters/src/kaspa-native.ts';
  `,
    resolveDir: root,
  },
  absWorkingDir: root,
  treeShaking: true,
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  outfile: resolve("vendor/reference.mjs"),
});
