const el = (id) => document.getElementById(id);
const f = el("form");
let state;
const panels = ["route", "agent", "journal"];
const navigation = document.querySelector(".steps");

function showPanel() {
  const requested = location.hash.slice(1);
  const current = panels.includes(requested) ? requested : "route";
  for (const id of panels) {
    el(id).hidden = id !== current;
    const link = navigation.querySelector(`a[href="#${id}"]`);
    if (id === current) link.setAttribute("aria-current", "step");
    else link.removeAttribute("aria-current");
  }
}

function navigate(id) {
  if (location.hash !== "#" + id) history.pushState(null, "", "#" + id);
  showPanel();
  if (navigation.getBoundingClientRect().bottom < 0)
    navigation.scrollIntoView({ block: "start" });
}

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href^='#']");
  if (
    !link ||
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const id = link.hash.slice(1);
  if (!panels.includes(id)) return;
  event.preventDefault();
  el("feedback").textContent = "";
  navigate(id);
  if (!navigation.contains(link))
    navigation.querySelector("[aria-current]").focus({ preventScroll: true });
});
window.addEventListener("popstate", showPanel);
window.addEventListener("hashchange", showPanel);
showPanel();

const tk = (s) => {
  const padded = s.padStart(9, "0");
  const fraction = padded.slice(-8).replace(/0+$/, "");
  return padded.slice(0, -8) + (fraction ? "," + fraction : "") + " TKAS";
};
const active = () => state.routes.find((r) => r.id === el("routes").value);
async function api(path, data) {
  const res = await fetch(
    path,
    data
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        }
      : {},
  );
  const result = await res.json();
  if (!res.ok) throw Error(result.error || "Service indisponible.");
  return result;
}
function entry(tag, text, cls) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function renderRoute() {
  const route = active();
  el("empty").hidden = !!route;
  el("access").hidden = !route;
  el("offer").textContent = "";
  el("answer").textContent = "";
  if (!route) return;
  el("url").textContent = route.url;
  el("amount").textContent = tk(route.amount);
  el("dest").textContent = route.payTo;
  el("mission").hidden = state.mode !== "simulation";
}
async function refresh(selected) {
  const previous = el("routes").value;
  state = await api("/api/state");
  el("mode").textContent =
    state.mode === "simulation" ? "Simulation locale" : "Réseau · Testnet-10";
  el("mode").dataset.ready = "true";
  el("example").disabled = false;
  const routes = state.routes.length;
  const sales = state.sales.length;
  el("route-count").textContent =
    routes > 1
      ? routes + " routes configurées"
      : routes === 1
        ? "1 route configurée"
        : "Configurer le service";
  el("sales-count").textContent =
    sales >= 100
      ? "100 derniers appels"
      : sales === 1
        ? "1 appel enregistré"
        : sales + " appels enregistrés";
  const select = el("routes");
  select.replaceChildren(...state.routes.map((r) => new Option(r.name, r.id)));
  if (selected || previous) select.value = selected || previous;
  if (!select.value && state.routes.length) select.selectedIndex = 0;
  if (!previous || selected || previous !== select.value) renderRoute();
  const list = el("sales");
  list.replaceChildren();
  for (const sale of state.sales) {
    const row = entry("tr", ""),
      name = entry("td", sale.name),
      hash = entry("td", "", "hash");
    name.append(entry("small", new Date(sale.created).toLocaleString("fr-FR")));
    if (sale.mode === "tn10") {
      const link = entry("a", sale.txid);
      link.href = "https://api-tn10.kaspa.org/transactions/" + sale.txid;
      hash.append(link);
    } else hash.append(entry("span", sale.txid));
    hash.append(
      entry(
        "small",
        (sale.mode === "simulation" ? "Simulée" : "TN10") +
          " · sortie " +
          sale.outputIndex,
      ),
    );
    row.append(
      name,
      entry("td", tk(sale.amount)),
      entry(
        "td",
        sale.status + (sale.upstreamStatus ? " · " + sale.upstreamStatus : ""),
        sale.status === "livré" ? "ok" : "issue",
      ),
      hash,
    );
    list.append(row);
  }
  el("table").hidden = !state.sales.length;
  el("no-sales").hidden = !!state.sales.length;
}
async function action(btn, output, fn) {
  btn.disabled = true;
  output.textContent = "";
  output.classList.remove("error");
  try {
    await fn();
  } catch (e) {
    output.textContent = e.message;
    output.classList.add("error");
  } finally {
    btn.disabled = false;
  }
}
el("example").onclick = () => {
  f.elements.name.value = "Rapport acquisition";
  f.elements.upstream.value = state.example;
  f.elements.price.value = "0,20";
  f.elements.payTo.value = state.exampleAddress || "";
  f.elements.credential.value = "";
  if (!state.exampleAddress) f.elements.payTo.focus();
};
f.onsubmit = (e) => {
  e.preventDefault();
  action(e.submitter, el("feedback"), async () => {
    const data = Object.fromEntries(new FormData(f));
    data.price = data.price.trim().replace(",", ".");
    const route = await api("/api/routes", data);
    await refresh(route.id);
    navigate("agent");
    navigation.querySelector("[aria-current]").focus({ preventScroll: true });
    el("feedback").textContent = "URL agent créée.";
  });
};
el("routes").onchange = renderRoute;
el("refresh").onclick = () =>
  action(el("refresh"), el("feedback"), () => refresh());
el("copy").onclick = () =>
  action(el("copy"), el("offer"), async () => {
    await navigator.clipboard.writeText(active().url);
    el("offer").textContent = "URL copiée.";
  });
el("quote").onclick = () =>
  action(el("quote"), el("offer"), async () => {
    const r = await fetch(active().url);
    if (r.status !== 402) throw Error("Devis indisponible · HTTP " + r.status);
    const offer = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(r.headers.get("payment-required")), (c) =>
          c.charCodeAt(0),
        ),
      ),
    ).accepts[0];
    el("offer").textContent =
      "HTTP 402 · " +
      offer.scheme +
      " · " +
      offer.network +
      " · " +
      offer.amount +
      " sompis";
  });
el("buy").onclick = () =>
  action(el("buy"), el("answer"), async () => {
    try {
      const result = await api("/api/mission", { id: active().id });
      el("answer").textContent =
        result.decision +
        " " +
        result.acquisitions +
        " acquisitions observées.";
    } finally {
      await refresh();
    }
  });
refresh().catch((e) => {
  el("feedback").textContent = e.message;
  el("mode").textContent = "Connexion indisponible";
});
