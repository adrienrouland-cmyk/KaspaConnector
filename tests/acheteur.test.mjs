import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import { start } from "../server.mjs";
import { openStorage } from "../storage.mjs";
import { SimulatedChain } from "../simulator.mjs";
import { payerAddress } from "../agent.mjs";
import { liveMission } from "../agent-tn10.mjs";

test("Acheteur TN10 sur chaîne injectée : refus, paiement incertain et reprise durable", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "comptoir-payer-"));
  const simulatedStore = openStorage(join(folder, "chaine-fictive"));
  const chain = new SimulatedChain(simulatedStore.db);
  const rest = {
    health: () => ({ ok: true }),
    getUtxosForAddress: (a) => chain.getUtxosForAddress(a),
    getTransaction: (id) => chain.getTransaction(id),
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
  const post = (path, data) =>
    fetch(app.origin + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  assert.equal((await post("/api/mission", {})).status, 404);
  const create = async (price) =>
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
