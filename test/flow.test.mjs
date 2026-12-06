import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../lib/api.mjs";
import { cleanFlow, diffFlow, sameFlow, saveFlow, validateFlow, validateFlowShape } from "../lib/flow.mjs";
import { mockFetch, noSleep } from "./mock-fetch.mjs";

const FLOW = {
  version: 2,
  updatedAt: "2026-12-06T20:26:18.106Z",
  nodes: [
    { id: "n1", type: "router", label: "Clasificar", router: { routes: [
      { key: "emergencias", description: "robo", targetNodeId: "n2" },
      { key: "menu", description: "ambiguo", targetNodeId: "n3" },
    ], fallbackRoute: "menu" } },
    { id: "n2", type: "subflow", label: "Emergencias", subflow: {
      agentId: "esp-1", agentName: "BN · Emergencias", returnNodeId: "n1",
      allowedTools: ["query_data_table", "bloquear_tarjeta", "bloquear_tarjta"],
    } },
    { id: "n3", type: "question", label: "¿En qué le ayudo?", options: ["a"] },
  ],
  edges: [{ id: "e1", from: "n1", to: "n2" }, { id: "e2", from: "n2", to: "n1" }],
};

function client(routes) {
  const { fetch, calls } = mockFetch(routes);
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  return { api: c.api, calls };
}

const specialistRoutes = {
  "GET /api/service/esp-1": () => ({ service: { code: "esp-1", name: "BN · Emergencias", configuration: { code: "c2" }, kbs: [] } }),
  "GET /api/configuration/c2": () => ({ code: "c2", prompts: [{ code: "p2" }] }),
  "GET /api/prompt/p2": () => ({ code: "p2", dataactions: [{ code: "da1", name: "bloquear_tarjeta" }], answers: { data_tables: ["tb1"] } }),
};

test("forma: rutas, aristas y fallbackRoute que apuntan a nodos inexistentes", () => {
  const bad = structuredClone(FLOW);
  bad.nodes[0].router.routes[1].targetNodeId = "n9";
  bad.nodes[0].router.fallbackRoute = "otra";
  bad.edges.push({ id: "e3", from: "n2", to: "n8" });
  const { errors } = validateFlowShape(bad);
  assert.ok(errors.some((e) => /«menu» apunta a n9/.test(e)));
  assert.ok(errors.some((e) => /fallbackRoute «otra»/.test(e)));
  assert.ok(errors.some((e) => /e3: to n8 no existe/.test(e)));
  assert.deepEqual(validateFlowShape(FLOW).errors, []);
});

test("allowedTools: un nombre que el especialista no tiene es error; las de plataforma activas pasan", async () => {
  const { api } = client(specialistRoutes);
  const r = await validateFlow(api, FLOW);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /bloquear_tarjta \(no es una acción de datos de «BN · Emergencias»/);
  assert.deepEqual(r.subflows[0].missing.length, 1);
});

test("allowedTools: herramienta de plataforma que el especialista no tiene activa", async () => {
  const flow = structuredClone(FLOW);
  flow.nodes[1].subflow.allowedTools = ["calculate_route"];
  const { api } = client(specialistRoutes);
  const r = await validateFlow(api, flow);
  assert.match(r.errors[0], /calculate_route \(herramienta de la plataforma: el especialista no tiene Google Maps con key\)/);
});

test("especialista inexistente", async () => {
  const { api } = client({ "GET /api/service/esp-1": () => ({ status: 404, body: { success: false, error: "no existe" } }) });
  const r = await validateFlow(api, FLOW);
  assert.match(r.errors[0], /esp-1 \(«BN · Emergencias»\) no se pudo leer \(no existe\)/);
});

test("saveFlow guarda flowData y flow_data iguales y conserva el resto de answers", async () => {
  let saved = { code: "p1", name: "Raíz", answers: { objective: "x", design_mode: "hybrid", flowData: { nodes: [] }, flow_data: { nodes: [] } } };
  const { api, calls } = client({
    "GET /api/prompt/p1": () => saved,
    "PUT /api/prompt/p1": (req) => { saved = { ...saved, ...req.body }; return saved; },
  });
  const flow = cleanFlow({ agent: "Raíz", ...FLOW });
  await saveFlow(api, "p1", flow, { sleep: noSleep, delayMs: 0, now: () => "2026-12-07T00:00:00.000Z" });
  const put = calls.find((c) => c.method === "PUT").body;
  assert.equal(put.name, "Raíz");
  assert.equal(put.answers.objective, "x");
  assert.deepEqual(put.answers.flowData, put.answers.flow_data);
  assert.equal(put.answers.flowData.agent, undefined, "el campo agent no se guarda");
  assert.equal(put.answers.flowData.updatedAt, "2026-12-07T00:00:00.000Z");
});

test("sameFlow ignora updatedAt; diffFlow nombra lo que cambia", () => {
  const b = structuredClone(FLOW);
  b.updatedAt = "otra";
  assert.ok(sameFlow(FLOW, b));
  b.nodes[1].subflow.allowedTools = ["query_data_table"];
  b.nodes.pop();
  b.edges.push({ id: "e9", from: "n1", to: "n1" });
  const d = diffFlow(FLOW, b);
  assert.ok(d.includes("~ nodo n2 «Emergencias»: subflow"));
  assert.ok(d.some((x) => x.startsWith("- nodo n3")));
  assert.ok(d.includes("+ arista e9 (n1 → n1)"));
});
