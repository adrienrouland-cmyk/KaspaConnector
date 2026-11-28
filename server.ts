import type {
  Route,
  Mode,
  Chain,
  AgentRoute,
  ConsoleState,
  Sale,
  CampaignReport,
} from "./contracts.ts";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  HandlerContext,
  ProtectedHandlerResult,
} from "@kaspa-x402/server";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { openStorage } from "./storage.ts";
import { SimulatedChain, NETWORK } from "./simulator.ts";
import {
  addressForScriptPublicKey,
  KaspaRestClient,
  scriptPublicKeyForAddress,
} from "./vendor/reference.mjs";
import { paymentServer } from "./payments.ts";
import { runDemo } from "./agent.ts";

export interface StartOptions {
  mode?: Mode;
  port?: number;
  folder?: string;
  chainOverride?: Chain;
  fetchUpstream?: (url: string, init: RequestInit) => Promise<Response>;
}

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const examplePath = "/exemple/campagnes";
const pagetypes: Record<string, [string, string]> = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/style.css": ["style.css", "text/css"],
};
const exampleReport: CampaignReport = {
  periode: "Octobre · échantillon fictif",
  devise: "EUR",
  campagnes: [
    { nom: "Recherche", depenseCentimes: 57600, acquisitions: 48 },
    { nom: "Newsletter", depenseCentimes: 18000, acquisitions: 30 },
    { nom: "Réseaux sociaux", depenseCentimes: 45000, acquisitions: 25 },
  ],
};
const fail = (message: string, status = 400) =>
  Object.assign(new Error(message), { status });
export function parsePrice(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d{0,10})(\.\d{1,8})?$/.test(value)
  )
    throw fail("Saisir un tarif positif avec au plus huit décimales.");
  const [whole, frac = ""] = value.split(".");
  const amount = BigInt(whole) * 100000000n + BigInt(frac.padEnd(8, "0"));
  if (!amount || amount > 18446744073709551615n)
    throw fail("Tarif hors limites.");
  return amount.toString();
}
async function readLimited(stream: AsyncIterable<Uint8Array>, limit: number) {
  const chunks = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > limit) throw fail("Réponse ou requête trop volumineuse.", 413);
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw fail("Envoyer du JSON.", 415);
  const s = await readLimited(req, 8192);
  try {
    const data = JSON.parse(s);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
    return data;
  } catch {
    throw fail("Objet JSON attendu.");
  }
}
function json(
  res: ServerResponse,
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(data));
}
function validateRoute(data: Record<string, unknown>, origin: string): Route {
  if (
    typeof data.name !== "string" ||
    !data.name.trim() ||
    data.name.trim().length > 80
  )
    throw fail("Nom de route requis (80 caractères maximum).");
  let upstream;
  try {
    if (typeof data.upstream !== "string") throw Error();
    upstream = new URL(data.upstream);
  } catch {
    throw fail("URL amont invalide.");
  }
  const example = upstream.href === origin + examplePath;
  if (
    (!example && upstream.protocol !== "https:") ||
    upstream.username ||
    upstream.password ||
    upstream.hash
  )
    throw fail(
      "Utiliser HTTPS ou la route locale d’exemple, sans identifiants dans l’URL.",
    );
  const credential = data.credential ?? "";
  if (typeof credential !== "string") throw fail("Nom de variable invalide.");
  if (
    credential &&
    (!/^MARCHAND_BEARER_[A-Z0-9_]+$/.test(credential) ||
      !process.env[credential])
  )
    throw fail("Variable MARCHAND_BEARER_* absente ou invalide.");
  if (typeof data.payTo !== "string") throw fail("Adresse kaspatest requise.");
  try {
    scriptPublicKeyForAddress(data.payTo, NETWORK);
  } catch {
    throw fail(
      "Adresse kaspatest invalide. Vérifier le préfixe et la somme de contrôle.",
    );
  }
  return {
    id: randomBytes(9).toString("hex"),
    name: data.name.trim(),
    upstream: upstream.href,
    amount: parsePrice(data.price),
    payTo: data.payTo,
    credential,
  };
}

export async function start({
  mode = "simulation",
  port = mode === "simulation" ? 4310 : 4311,
  folder = join(ROOT, "data", mode),
  chainOverride,
  fetchUpstream = fetch,
}: StartOptions = {}) {
  if (!["tn10", "simulation"].includes(mode)) throw Error("Mode inconnu");
  const storage = openStorage(folder);
  const { db } = storage;
  const chain =
    chainOverride ??
    (mode === "simulation"
      ? new SimulatedChain(db)
      : new KaspaRestClient("https://api-tn10.kaspa.org", {
          timeoutMs: 5000,
          acceptanceTimeoutMs: 15000,
        }));
  const servers = new Map<string, ReturnType<typeof paymentServer>>();
  let origin: string;
  const getRoute = (id: string) =>
    db.prepare("SELECT * FROM routes WHERE id=?").get(id) as Route | undefined;
  const viewRoute = (r: Route): AgentRoute => ({
    ...r,
    url: origin + "/r/" + r.id,
  });
  const sales = (): Sale[] => {
    const rows = db
      .prepare(
        "SELECT s.txid,s.routeId,r.name,s.amount,s.payTo,s.outputIndex,s.identifier,s.created,s.status,s.upstreamStatus FROM sales s JOIN routes r ON r.id=s.routeId ORDER BY s.rowid DESC LIMIT 100",
      )
      .all() as Omit<Sale, "mode">[];
    return rows.map((row) => ({ ...row, mode }));
  };
  async function deliver(
    route: Route,
    ctx: HandlerContext,
  ): Promise<ProtectedHandlerResult> {
    if (ctx.payment.scheme !== "exact") throw Error("Paiement exact attendu.");
    const { transactionId: txid, paymentOutputIndex } = ctx.payment;
    const previous = db
      .prepare("SELECT result FROM sales WHERE txid=?")
      .get(txid);
    if (previous) {
      if (typeof previous.result === "string")
        return JSON.parse(previous.result);
      throw Error("Livraison déjà engagée.");
    }
    db.prepare("INSERT INTO sales VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      txid,
      route.id,
      route.amount,
      route.payTo,
      paymentOutputIndex,
      ctx.paymentIdentifier ?? null,
      new Date().toISOString(),
      "à vérifier",
      null,
      null,
    );
    let result,
      upstreamStatus = null;
    try {
      const token =
        route.upstream === origin + examplePath
          ? "connecteur-demo"
          : route.credential && process.env[route.credential];
      if (route.credential && !token) throw Error("Accès technique absent");
      const response = await fetchUpstream(route.upstream, {
        headers: token
          ? { authorization: "Bearer " + token, accept: "application/json" }
          : { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.any(
          [AbortSignal.timeout(4000), ctx.request.signal].filter(
            (signal): signal is AbortSignal => signal !== undefined,
          ),
        ),
      });
      upstreamStatus = response.status;
      if (
        !response.body ||
        !response.ok ||
        !/[/+]json(?:;|$)/i.test(response.headers.get("content-type") ?? "")
      ) {
        await response.body?.cancel();
        throw Error("Réponse amont inutilisable");
      }
      result = {
        status: response.status,
        body: JSON.parse(await readLimited(response.body, 100_000)),
      };
    } catch {
      result = {
        status: 502,
        body: {
          error: "livraison_amont_impossible",
          txid,
          upstreamStatus,
          action:
            "Contacter le marchand avec le TXID. Le paiement est enregistré.",
        },
      };
    }
    db.prepare(
      "UPDATE sales SET status=?,upstreamStatus=?,result=? WHERE txid=?",
    ).run(
      result.status === 502 ? "échec amont" : "livré",
      upstreamStatus,
      JSON.stringify(result),
      txid,
    );
    return result;
  }
  const server = createServer(
    { maxHeaderSize: 128 * 1024 },
    async (req, res) => {
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-connecteur-mode", mode);
      try {
        if (
          req.headers.host !== new URL(origin).host ||
          (req.headers.origin && req.headers.origin !== origin)
        )
          throw fail("Origine locale incorrecte.", 403);
        const path = req.url ?? "";
        if (req.method === "GET" && Object.hasOwn(pagetypes, path)) {
          const [file, mime] = pagetypes[path];
          const bytes = await readFile(join(ROOT, "public", file));
          res.setHeader(
            "content-security-policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
          );
          res.writeHead(200, { "content-type": mime + "; charset=utf-8" });
          return res.end(bytes);
        }
        if (req.method === "GET" && path === examplePath) {
          if (
            !["Bearer abonne-demo", "Bearer connecteur-demo"].includes(
              req.headers.authorization ?? "",
            )
          )
            throw fail("Accès abonné requis.", 401);
          return json(res, 200, exampleReport);
        }
        if (req.method === "GET" && path === "/api/state")
          return json(res, 200, {
            mode,
            network: NETWORK,
            example: origin + examplePath,
            exampleAddress:
              mode === "simulation"
                ? addressForScriptPublicKey(
                    "000020" + "21".repeat(32) + "ac",
                    NETWORK,
                  )
                : null,
            routes: (
              db
                .prepare("SELECT * FROM routes ORDER BY rowid DESC")
                .all() as Route[]
            ).map(viewRoute),
            sales: sales(),
          } satisfies ConsoleState);
        if (req.method === "POST" && path === "/api/routes") {
          const route = validateRoute(await body(req), origin);
          db.prepare("INSERT INTO routes VALUES(?,?,?,?,?,?)").run(
            route.id,
            route.name,
            route.upstream,
            route.amount,
            route.payTo,
            route.credential,
          );
          return json(res, 201, viewRoute(route));
        }
        if (
          req.method === "POST" &&
          path === "/api/simulation/credit" &&
          mode === "simulation"
        ) {
          const { address } = await body(req);
          if (typeof address !== "string" || !(chain instanceof SimulatedChain))
            throw fail("Adresse ou mode invalide.");
          try {
            scriptPublicKeyForAddress(address, NETWORK);
          } catch {
            throw fail("Adresse de test invalide.");
          }
          return json(res, 201, chain.fund(address));
        }
        if (
          req.method === "POST" &&
          path === "/api/mission" &&
          mode === "simulation"
        ) {
          if (!(chain instanceof SimulatedChain)) throw fail("Mode invalide.");
          const input = await body(req);
          const route = typeof input.id === "string" && getRoute(input.id);
          if (!route) throw fail("Choisir une route.", 404);
          try {
            return json(
              res,
              200,
              await runDemo(viewRoute(route), (address) => chain.fund(address)),
            );
          } catch (e) {
            throw fail(e instanceof Error ? e.message : String(e), 422);
          }
        }
        const match = /^\/r\/([a-f0-9]{18})$/.exec(path);
        if (match && req.method === "GET") {
          const route = getRoute(match[1]);
          if (!route) throw fail("Route inconnue.", 404);
          if (!servers.has(route.id))
            servers.set(route.id, paymentServer(route, storage, chain));
          const url = viewRoute(route).url;
          const response = await servers.get(route.id)!.handlePaidRequest(
            {
              routeAccess: "public",
              admissionKey: createHash("sha256")
                .update(req.socket.remoteAddress ?? "loopback")
                .digest("hex"),
              method: "GET",
              url,
              resource: {
                url,
                description: route.name,
                mimeType: "application/json",
              },
              headers: Object.fromEntries(
                Object.entries(req.headers).filter(
                  (h): h is [string, string] => typeof h[1] === "string",
                ),
              ),
              paymentScheme: "exact",
            },
            (ctx) => deliver(route, ctx),
          );
          return json(res, response.status, response.body, response.headers);
        }
        throw fail("Route ou méthode inconnue.", 404);
      } catch (e) {
        if (!res.headersSent) {
          const known =
            e instanceof Error && "status" in e && typeof e.status === "number";
          json(res, known ? Number(e.status) : 500, {
            error: known ? e.message : "Erreur interne.",
          });
        } else res.end();
      }
    },
  );
  try {
    await new Promise<void>((ok, no) =>
      server.once("error", no).listen(port, "127.0.0.1", ok),
    );
  } catch (e) {
    storage.close();
    throw e;
  }
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    origin,
    chain,
    close: async () => {
      await new Promise<void>((ok, no) =>
        server.close((error) => (error ? no(error) : ok())),
      );
      storage.close();
    },
  };
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  const mode = process.argv.includes("--tn10") ? "tn10" : "simulation";
  const app = await start({
    mode,
    port: process.env.PORT ? Number(process.env.PORT) : undefined,
  });
  console.log(
    `KaspaConnector · ${mode === "simulation" ? "SIMULATION locale" : "TESTNET-10"} · ${app.origin}`,
  );
  process.once("SIGTERM", () => app.close());
  process.once("SIGINT", () => app.close());
}
