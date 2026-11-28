import type { StartOptions } from "../server.ts";
import type { Chain } from "../contracts.ts";
import { SimulatedChain } from "../simulator.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { start } from "../server.ts";
import { prepareDemo, decide } from "../agent.ts";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
} from "@kaspa-x402/core";

function fund(chain: Chain, address: string) {
  assert.ok(chain instanceof SimulatedChain);
  return chain.fund(address);
}

test("Achat, concurrence, rejeu, panne amont et redémarrage", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "connecteur-test-"));
  let count = 0,
    broken = false;
  const options: StartOptions = {
    folder,
    port: 0,
    fetchUpstream: (url, init) => {
      count++;
      if (broken) throw Error("panne amont injectée");
      return fetch(url, init);
    },
  };
  let app = await start(options);
  t.after(async () => {
    await app.close();
    await rm(folder, { recursive: true, force: true });
  });
  const state = async () => (await fetch(app.origin + "/api/state")).json();
  const post = (path: string, data: unknown) =>
    fetch(app.origin + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  const initial = await state();
  const data = {
    name: "Rapport acquisition",
    upstream: initial.example,
    price: "0.20",
    payTo: initial.exampleAddress,
  };
  assert.equal((await post("/api/routes", { ...data, payTo: "" })).status, 400);
  assert.equal(
    (await post("/api/routes", { ...data, price: "0.000000001" })).status,
    400,
  );
  const saved = await post("/api/routes", data);
  assert.equal(saved.status, 201);
  const route = await saved.json();
  assert.equal((await fetch(initial.example)).status, 401);
  const old = await (
    await fetch(initial.example, {
      headers: { authorization: "Bearer abonne-demo" },
    })
  ).json();
  const quote = await fetch(route.url);
  assert.equal(quote.status, 402, await quote.clone().text());
  assert.equal(
    decodePaymentRequiredHeader(quote.headers.get("payment-required")!)
      .accepts[0].amount,
    "20000000",
  );
  assert.equal(count, 0);
  const payment = await prepareDemo(route.url, route.payTo, (a) =>
    fund(app.chain, a),
  );
  const call = (url = route.url) =>
    fetch(url, { headers: { ...payment.headers, connection: "close" } });
  const buy = await call();
  assert.equal(buy.status, 200, await buy.clone().text());
  assert.deepEqual(await buy.json(), old);
  assert.equal(
    decodePaymentResponseHeader(buy.headers.get("payment-response")!)
      .transaction,
    payment.txid,
  );
  assert.equal((await state()).sales[0].status, "livré");
  assert.equal(count, 1);
  const others = await Promise.all([call(), call()]);
  for (const r of others) assert.equal(r.status, 200);
  const second = await (
    await post("/api/routes", { ...data, name: "Autre ressource" })
  ).json();
  assert.notEqual((await call(second.url)).status, 200);
  assert.equal(count, 1);
  const port = Number(new URL(app.origin).port);
  await app.close();
  app = await start({ ...options, port });
  const resumed = await call().catch(() => call());
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal(count, 1);
  assert.equal(decide(old).campagne, "Newsletter");
  const mission = await post("/api/mission", { id: route.id });
  assert.equal(mission.status, 200, await mission.clone().text());
  assert.equal((await mission.json()).campagne, "Newsletter");
  const simultaneous = await prepareDemo(route.url, route.payTo, (a) =>
    fund(app.chain, a),
  );
  const first = await Promise.all(
    [1, 2].map(() => fetch(route.url, { headers: simultaneous.headers })),
  );
  for (const r of first) assert.equal(r.status, 200, await r.clone().text());
  assert.equal(count, 3);
  broken = true;
  const lost = await prepareDemo(route.url, route.payTo, (a) =>
    fund(app.chain, a),
  );
  for (let i = 0; i < 2; i++) {
    const response = await fetch(route.url, { headers: lost.headers });
    assert.equal(response.status, 502, await response.clone().text());
    assert.equal(
      decodePaymentResponseHeader(response.headers.get("payment-response")!)
        .transaction,
      lost.txid,
    );
  }
  assert.equal(count, 4);
  assert.equal((await state()).sales[0].status, "échec amont");
  const blocked = await prepareDemo(route.url, route.payTo, (a) =>
    fund(app.chain, a),
  );
  const getTx = app.chain.getTransaction;
  app.chain.getTransaction = () => {
    throw Error("indexeur inaccessible");
  };
  const denied = await fetch(route.url, { headers: blocked.headers });
  assert.notEqual(denied.status, 200);
  assert.equal(count, 4);
  app.chain.getTransaction = getTx;
  assert.equal((await state()).sales.length, 4);
});

test("Route HTTPS d'un éditeur avec son accès technique", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "connecteur-bearer-"));
  const key = "MARCHAND_BEARER_TEST_CONNECTEUR";
  const savedEnv = process.env[key];
  process.env[key] = "acces-fictif-de-test";
  let deliveries = 0;
  const endpoint = "https://editeur.example/ventes?periode=octobre";
  const app = await start({
    folder,
    port: 0,
    fetchUpstream: async (url, { headers, redirect }) => {
      assert.equal(url, endpoint);
      assert.deepEqual(headers, {
        authorization: "Bearer acces-fictif-de-test",
        accept: "application/json",
      });
      assert.equal(redirect, "error");
      deliveries++;
      return Response.json({ ventes: 12 });
    },
  });
  t.after(async () => {
    await app.close();
    if (savedEnv === undefined) delete process.env[key];
    else process.env[key] = savedEnv;
    await rm(folder, { recursive: true, force: true });
  });
  const state = await (await fetch(app.origin + "/api/state")).json();
  const save = await fetch(app.origin + "/api/routes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Données de ventes",
      upstream: endpoint,
      credential: key,
      price: "0.2",
      payTo: state.exampleAddress,
    }),
  });
  assert.equal(save.status, 201);
  const route = await save.json();
  const paid = await prepareDemo(route.url, route.payTo, (a) =>
    fund(app.chain, a),
  );
  assert.equal(deliveries, 0);
  const response = await fetch(route.url, {
    headers: { ...paid.headers, authorization: "Bearer client-fictif" },
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { ventes: 12 });
  assert.equal(deliveries, 1);
  assert.equal(
    (await (await fetch(app.origin + "/api/state")).text()).includes(
      "acces-fictif-de-test",
    ),
    false,
  );
});
