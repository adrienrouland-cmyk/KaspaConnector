import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import { start } from "../server.ts";
import { openStorage } from "../storage.ts";
import { SimulatedChain } from "../simulator.ts";
import { payerAddress } from "../agent.ts";
import { liveMission, walletFolder } from "../agent-tn10.ts";

test("Le renommage conserve le journal des achats TN10 existants", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kaspaconnector-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = join(root, "comptoir-tn10");
  await mkdir(previous);
  assert.equal(walletFolder(root), join(root, "kaspaconnector-tn10"));
  await writeFile(join(previous, "achats.sqlite"), "");
  assert.equal(walletFolder(root), previous);
});

test("Acheteur TN10 sur chaîne injectée : refus, paiement incertain et reprise durable", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "kaspaconnector-payer-"));
  const simulatedStore = openStorage(join(folder, "chaine-fictive"));
  const chain = new SimulatedChain(simulatedStore.db);
  const rest = {
    health: () => ({ ok: true }),
    getUtxosForAddress: (a: string) => chain.getUtxosForAddress(a),
    getTransaction: (id: string) => chain.getTransaction(id),
  };
  let calls = 0;
  const app = await start({
    mode: "tn10",
    port: 0,
    folder: join(folder, "marchand"),
    chainOverride: chain,
    fetchUpstream: (url, init) => {
      calls++;
      return fetch(url, init);
    },
  });
  t.after(async () => {
    await app.close();
    simulatedStore.close();
    await rm(folder, { recursive: true, force: true });
  });
  const key = schnorr.utils.randomSecretKey(),
    payTo = payerAddress(schnorr.utils.randomSecretKey());
  chain.fund(payerAddress(key));
  const post = (path: string, data: unknown) =>
    fetch(app.origin + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  assert.equal((await post("/api/mission", {})).status, 404);
  const create = async (price: string) =>
    (
      await post("/api/routes", {
        name: "Campagnes",
        upstream: app.origin + "/exemple/campagnes",
        price,
        payTo,
      })
    ).json();
  const order = {
    key,
    payTo,
    mission: "test-1",
    folder: join(folder, "acheteur"),
    rest,
  };
  const expensive = await create("0.26");
  await assert.rejects(liveMission({ ...order, url: expensive.url }));
  const route = await create("0.2");
  await assert.rejects(
    liveMission({ ...order, url: route.url, payTo: payerAddress(key) }),
  );
  assert.equal(calls, 0);
  const input = { ...order, url: route.url };
  await assert.rejects(
    liveMission({ ...input, rest: { ...rest, getTransaction: () => null } }),
    /non corroborée/,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    liveMission({ ...input, mission: "autre" }),
    /rapprocher/,
  );
  const result = await liveMission(input);
  assert.equal(result.campagne, "Newsletter");
  assert.equal(result.amount, "20000000");
  assert.equal(result.txid.length, 64);
  assert.deepEqual(await liveMission(input), result);
  assert.equal(calls, 1);
});
