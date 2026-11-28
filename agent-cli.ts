import type { ConsoleState } from "./contracts.ts";
import { buyDemoReport, decide } from "./agent.ts";
const base = new URL(process.env.CONNECTEUR_URL || "http://127.0.0.1:4310");
if (base.hostname !== "127.0.0.1" || base.protocol !== "http:")
  throw Error("L’agent de démonstration cible le connecteur local.");
const state: ConsoleState = await (
  await fetch(new URL("/api/state", base))
).json();
if (state.mode !== "simulation")
  throw Error(
    "L’agent de démonstration utilise exclusivement des fonds simulés.",
  );
const args = process.argv.slice(2);
const id = args.find((arg) => arg !== "--donnees");
const route = id ? state.routes.find((r) => r.id === id) : state.routes[0];
if (!route || new URL(route.url).origin !== base.origin)
  throw Error(
    "Créer et sélectionner une route locale dans la console marchande.",
  );
const result = await buyDemoReport(route, async (address) => {
  const response = await fetch(new URL("/api/simulation/credit", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address }),
  });
  if (response.status !== 201) throw Error("Crédit fictif indisponible.");
  return response.json();
});
if (args.includes("--donnees")) {
  // Le modèle reçoit les mesures utiles et la référence publique de son achat.
  const { campagnes, periode, devise } = result.rapport;
  if (!Array.isArray(campagnes))
    throw Error("Rapport acheté sans données de campagne. TXID " + result.txid);
  const mesures = campagnes.map(({ nom, depenseCentimes, acquisitions }) => ({
    nom,
    depenseCentimes,
    acquisitions,
  }));
  console.log(
    JSON.stringify(
      {
        mode: result.mode,
        txid: result.txid,
        amount: result.amount,
        periode,
        devise,
        campagnes: mesures,
      },
      null,
      2,
    ),
  );
} else {
  console.log(
    JSON.stringify({ ...result, ...decide(result.rapport) }, null, 2),
  );
}
