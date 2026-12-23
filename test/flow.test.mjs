import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../lib/api.mjs";
import { cleanFlow, diffFlow, flowOf, orchestrates, sameFlow, saveFlow, validateFlow, validateFlowShape } from "../lib/flow.mjs";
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
      agentId: "esp-1", agentName: "BN · Emergencias", workerName: "emergencias", returnNodeId: "n1",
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

const specialist = ({ integrations = {}, answers = {}, profile = null } = {}) => ({
  "GET /api/service/esp-1": () => ({ service: { code: "esp-1", name: "BN · Emergencias", configuration: { code: "c2" }, kbs: [], integrations } }),
  "GET /api/service/esp-1/profile": () => ({ agentId: "esp-1", profile }),
  "GET /api/configuration/c2": () => ({ code: "c2", prompts: [{ code: "p2" }] }),
  "GET /api/prompt/p2": () => ({ code: "p2", dataactions: [{ code: "da1", name: "bloquear_tarjeta" }], answers }),
});

test("forma: las reglas de error de la plataforma que se ven sin red", () => {
  const bad = structuredClone(FLOW);
  bad.nodes[0].router.routes[1].targetNodeId = "n9";
  delete bad.nodes[0].router.fallbackRoute;
  bad.nodes[1].subflow.workerName = "Emergencias Bancarias";
  bad.nodes.push({ id: "n4", type: "nodo_raro" });
  bad.edges.push({ id: "e3", from: "n2", to: "n8" });
  const { errors, warnings } = validateFlowShape(bad);
  assert.ok(errors.some((e) => /«menu» apunta a n9/.test(e)));
  assert.ok(errors.some((e) => /falta fallbackRoute/.test(e)));
  assert.ok(errors.some((e) => /workerName en snake_case/.test(e)));
  assert.ok(errors.some((e) => /e3: to n8 no existe/.test(e)));
  assert.ok(warnings.some((w) => /«nodo_raro» desconocido; la plataforma lo trata como «message»/.test(w)));
  assert.deepEqual(validateFlowShape(FLOW).errors, []);
});

test("allowedTools: el nombre que el especialista no tiene es error; las de siempre pasan", async () => {
  const { api } = client(specialist());
  const flow = structuredClone(FLOW);
  flow.nodes[1].subflow.allowedTools.push("get_current_time", "scrape_webpage", "recall_customer");
  const r = await validateFlow(api, flow);
  assert.equal(r.source, "local", "sin el endpoint de la plataforma usa la revisión local");
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /bloquear_tarjta \(no es una acción de datos de «BN · Emergencias».*la descarta sin avisar/);
});

test("allowedTools: herramientas de plataforma según lo que el especialista tiene activo", async () => {
  const flow = structuredClone(FLOW);
  flow.nodes[1].subflow.allowedTools = ["compare_routes", "registrar_callback", "recall_customer"];
  let r = await validateFlow(client(specialist()).api, flow);
  assert.ok(r.errors.some((e) => /compare_routes .*Google Maps con key/.test(e)));
  assert.ok(r.errors.some((e) => /registrar_callback .*callbacks activados/.test(e)));
  assert.ok(!r.errors.some((e) => /recall_customer/.test(e)), "memoria encendida por defecto");

  r = await validateFlow(client(specialist({
    integrations: { google_maps: { api_key: "AIza" + "x".repeat(35) } },
    answers: { callbacks: { enabled: true } },
    profile: { memoryPolicy: { customer: { enabled: false } } },
  })).api, flow);
  assert.deepEqual(r.errors.map((e) => e.replace(/ \(.*/, "")), ["subflow n2 «Emergencias»: allowedTools incluye recall_customer"]);
});

test("sin allowedTools el especialista no recibe herramientas: aviso", async () => {
  const flow = structuredClone(FLOW);
  flow.nodes[1].subflow.allowedTools = [];
  const r = await validateFlow(client(specialist()).api, flow);
  assert.ok(r.warnings.some((w) => /no recibe ninguna herramienta/.test(w)));
});

test("usa la validación de la plataforma cuando responde (sin duplicar avisos de herramientas)", async () => {
  const { api, calls } = client({
    ...specialist(),
    "POST /api/prompt/flows/validate": () => ({ valid: false, issues: [
      { code: "router_without_fallback", severity: "error", message: "El router no tiene ruta por defecto.", nodeId: "n1" },
      { code: "tool_not_available", severity: "warning", message: "La herramienta 'x' no está disponible en este agente." },
      { code: "subflow_not_found", severity: "error", message: "El agente trabajador 'esp-1' no existe o no es accesible.", nodeId: "n2" },
      { code: "edge_cycle", severity: "info", message: "El flujo tiene ciclos." },
    ] }),
  });
  const r = await validateFlow(api, FLOW);
  assert.equal(r.source, "plataforma");
  assert.ok(r.errors.includes("El router no tiene ruta por defecto. [n1 «Clasificar»]"));
  assert.ok(!r.warnings.some((w) => /'x'/.test(w)));
  assert.ok(!r.errors.some((e) => /trabajador/.test(e)), "subflow_not_found del endpoint es falso para agentes");
  assert.deepEqual(r.infos, ["El flujo tiene ciclos."]);
  assert.ok(calls.find((c) => c.path === "/api/prompt/flows/validate").body.flow.nodes);
});

test("especialista inexistente y especialista igual al raíz", async () => {
  let r = await validateFlow(client({ "GET /api/service/esp-1": () => ({ status: 404, body: { success: false, error: "no existe" } }) }).api, FLOW);
  assert.match(r.errors[0], /esp-1 \(«BN · Emergencias»\) no se pudo leer \(no existe\)/);
  r = await validateFlow(client(specialist()).api, FLOW, { rootCode: "esp-1" });
  assert.match(r.errors[0], /es el mismo agente raíz/);
});

test("saveFlow guarda flowData y flow_data iguales y conserva el resto de answers", async () => {
  let saved = { code: "p1", name: "Raíz", answers: { objective: "x", design_mode: "hybrid", flowData: { nodes: [] }, flow_data: { nodes: [] } } };
  const { api, calls } = client({
    "GET /api/prompt/p1": () => saved,
    "PUT /api/prompt/p1": (req) => { saved = { ...saved, ...req.body }; return saved; },
  });
  await saveFlow(api, "p1", cleanFlow({ agent: "Raíz", ...FLOW }), { sleep: noSleep, delayMs: 0, now: () => "2026-12-07T00:00:00.000Z" });
  const put = calls.find((c) => c.method === "PUT").body;
  assert.equal(put.name, "Raíz");
  assert.equal(put.answers.objective, "x");
  assert.deepEqual(put.answers.flowData, put.answers.flow_data);
  assert.equal(put.answers.flowData.agent, undefined, "el campo agent no se guarda");
  assert.equal(put.answers.flowData.updatedAt, "2026-12-07T00:00:00.000Z");
});

test("flowOf lee flow_data primero (como el runtime); orchestrates mira router/subflow", () => {
  assert.equal(flowOf({ answers: { flowData: { nodes: [1] }, flow_data: { nodes: [2] } } }).nodes[0], 2);
  assert.ok(orchestrates(FLOW));
  assert.ok(!orchestrates({ nodes: [{ id: "a", type: "question" }] }));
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

// ---- copias de instrucciones, requiresApproval y escritura con confirmación

const fakeTools = (over = {}) => async () => ({
  name: "BN · Emergencias",
  tools: new Set(["bloquear_tarjeta", "query_data_table"]),
  permissions: new Map([["bloquear_tarjeta", "WRITE"]]),
  instructions: "Pide la cédula. Antes de bloquear, pide confirmación al cliente.",
  ...over,
});
const sub = (extra = {}, agent) => ({
  version: 2,
  nodes: [{ id: "n2", type: "subflow", label: "Emergencias", ...(agent ? { agent } : {}), subflow: {
    agentId: "esp-1", workerName: "emergencias", allowedTools: ["bloquear_tarjeta"], ...extra,
  } }],
  edges: [],
});

test("copia de instrucciones: avisa si el nodo tiene una distinta a la del especialista", async () => {
  const { api } = client({});
  const viejo = await validateFlow(api, sub({}, { instructions: "texto viejo" }), { readTools: fakeTools(), platform: false });
  assert.ok(viejo.warnings.some((w) => /copia de instrucciones del nodo .* --refresh-agents/.test(w)));
  assert.equal(viejo.subflows[0].stale, true);
  const igual = await validateFlow(api, sub({}, { instructions: "Pide la cédula. Antes de bloquear, pide confirmación al cliente.\n" }), { readTools: fakeTools(), platform: false });
  assert.ok(!igual.warnings.some((w) => /copia de instrucciones/.test(w)), "espacios al final no cuentan");
  const sinCopia = await validateFlow(api, sub(), { readTools: fakeTools(), platform: false });
  assert.ok(!sinCopia.warnings.some((w) => /copia de instrucciones/.test(w)));
});

test("refreshAgentCopies copia las instrucciones del especialista solo donde difieren", async () => {
  const { refreshAgentCopies } = await import("../lib/flow.mjs");
  const flow = sub({}, { instructions: "texto viejo", model: "m1" });
  const r = await refreshAgentCopies(flow, fakeTools());
  assert.equal(r.refreshed.length, 1);
  assert.equal(r.flow.nodes[0].agent.instructions, "Pide la cédula. Antes de bloquear, pide confirmación al cliente.");
  assert.equal(r.flow.nodes[0].agent.model, "m1", "el resto de la copia queda igual");
  assert.equal(flow.nodes[0].agent.instructions, "texto viejo", "no muta el original");
  const again = await refreshAgentCopies(r.flow, fakeTools());
  assert.equal(again.refreshed.length, 0);
  const none = await refreshAgentCopies(sub(), fakeTools());
  assert.equal(none.flow.nodes[0].agent, undefined, "sin copia no se crea una");
});

test("requiresApproval sin nodo approval que la conceda es error; con él, no", async () => {
  const { api } = client({});
  const r = await validateFlow(api, sub({ requiresApproval: ["bloquear_tarjeta"] }), { readTools: fakeTools(), platform: false });
  assert.ok(r.errors.some((e) => /«bloquear_tarjeta» está en requiresApproval y ningún nodo approval la concede/.test(e)));
  const flow = sub({ requiresApproval: ["bloquear_tarjeta"] });
  flow.nodes.push({ id: "a1", type: "approval", approval: { tools: ["bloquear_tarjeta"] } });
  const ok = await validateFlow(api, flow, { readTools: fakeTools(), platform: false });
  assert.ok(!ok.errors.some((e) => /requiresApproval/.test(e)));
});

test("escritura + especialista que pide confirmación: avisa del turno del «sí»", async () => {
  const { api } = client({});
  const r = await validateFlow(api, sub(), { readTools: fakeTools(), platform: false });
  assert.ok(r.warnings.some((w) => /pide confirmación antes de usar bloquear_tarjeta \(WRITE\)/.test(w)));
  const lectura = await validateFlow(api, sub(), { readTools: fakeTools({ permissions: new Map([["bloquear_tarjeta", "READ"]]) }), platform: false });
  assert.ok(!lectura.warnings.some((w) => /pide confirmación/.test(w)));
  const sinConfirmar = await validateFlow(api, sub(), { readTools: fakeTools({ instructions: "Bloquea la tarjeta." }), platform: false });
  assert.ok(!sinConfirmar.warnings.some((w) => /pide confirmación/.test(w)));
});

test("agentTools: lee el permiso de la acción y las instrucciones del especialista", async () => {
  const { agentTools } = await import("../lib/flow.mjs");
  const routes = specialist({ answers: { instructions: "Confirma antes de bloquear." } });
  routes["GET /api/prompt/p2"] = () => ({ code: "p2", dataactions: [{ code: "da1", name: "bloquear tarjeta" }], answers: { instructions: "Confirma antes de bloquear." } });
  routes["GET /api/data-action/da1"] = () => ({ code: "da1", name: "bloquear tarjeta", permission: "WRITE" });
  const { api } = client(routes);
  const a = await agentTools(api, "esp-1");
  assert.equal(a.permissions.get("bloquear_tarjeta"), "WRITE");
  assert.equal(a.instructions, "Confirma antes de bloquear.");
});

// ---- herramientas de tablas según el acceso real

test("tablas: upsert solo con una tabla visible read_write; sin permiso, «sin verificar»", async () => {
  const { agentTools, visibleTables } = await import("../lib/flow.mjs");
  const T = (code, access, extra = {}) => ({ dtb_code: code, dtb_name: code, dtb_agent_access: access, dtb_status: 1, ...extra });
  assert.deepEqual(visibleTables([T("a", "read"), T("b", "none"), T("c", "read_write", { dtb_status: 0 })]).map((t) => t.dtb_code), ["a"]);
  assert.deepEqual(visibleTables([T("a", "read"), T("b", "read_write")], { data_tables: ["a"] }).map((t) => t.dtb_code), ["a"], "answers.data_tables acota");
  assert.equal(visibleTables(null), null);

  const { api } = client(specialist());
  const soloLectura = await agentTools(api, "esp-1", { loadTables: async () => [T("a", "read")] });
  assert.ok(soloLectura.tools.has("query_data_table"));
  assert.ok(!soloLectura.tools.has("upsert_data_table_row"));
  const escritura = await agentTools(api, "esp-1", { loadTables: async () => [T("a", "read_write")] });
  assert.ok(escritura.tools.has("upsert_data_table_row"));
  assert.equal(escritura.unverified.size, 0);
  const sinPermiso = await agentTools(api, "esp-1", { loadTables: async () => null });
  assert.ok(sinPermiso.unverified.has("upsert_data_table_row") && sinPermiso.unverified.has("query_data_table"));

  const flow = sub({}, undefined);
  flow.nodes[0].subflow.allowedTools = ["upsert_data_table_row"];
  const err = await validateFlow(api, flow, { readTools: () => agentTools(api, "esp-1", { loadTables: async () => [T("a", "read")] }), platform: false });
  assert.ok(err.errors.some((e) => /upsert_data_table_row .*agent_access read_write/.test(e)), "tabla solo lectura: error");
  const warn = await validateFlow(api, flow, { readTools: () => agentTools(api, "esp-1", { loadTables: async () => null }), platform: false });
  assert.ok(!warn.errors.length);
  assert.ok(warn.warnings.some((w) => /upsert_data_table_row sin verificar: .*DATA TABLES/.test(w)));
  assert.deepEqual(warn.subflows[0].unverified, ["upsert_data_table_row"]);
});

test("especialista con tablas y nodo que no autoriza las herramientas de tablas: aviso", async () => {
  const { agentTools } = await import("../lib/flow.mjs");
  const T = (code, name, access) => ({ dtb_code: code, dtb_name: name, dtb_agent_access: access, dtb_status: 1 });
  const all = [T("t1", "Planes", "read"), T("t2", "Clientes", "read_write"), T("t3", "Oculta", "none")];
  const warningsFor = async (allowedTools, { linked, tables = all } = {}) => {
    const { api } = client(specialist({ answers: linked ? { data_tables: linked } : {} }));
    const r = await validateFlow(api, sub({ allowedTools }), {
      readTools: () => agentTools(api, "esp-1", { loadTables: async () => tables }), readRows: async () => null, platform: false,
    });
    assert.deepEqual(r.errors, []);
    return r.warnings.filter((w) => /allowedTools/.test(w));
  };

  const vacio = await warningsFor([]);
  assert.equal(vacio.length, 1, "un solo aviso por nodo");
  assert.match(vacio[0], /no recibe ninguna herramienta.*ve 2 tabla\(s\) de datos \(«Planes», «Clientes»\).*query_data_table.*upsert_data_table_row/);

  const soloLectura = await warningsFor([], { linked: [{ code: "t1" }] });
  assert.match(soloLectura[0], /tiene enlazadas 1 tabla\(s\) de datos \(«Planes»\)/);
  assert.doesNotMatch(soloLectura[0], /upsert_data_table_row/, "sin tabla read_write no sugiere escribir");

  const otras = await warningsFor(["bloquear_tarjeta"], { linked: ["t1"] });
  assert.match(otras[0], /allowedTools no incluye herramientas de tablas.*«Planes»/);
  assert.deepEqual(await warningsFor(["bloquear_tarjeta"]), [], "sin tablas enlazadas y con otras herramientas no avisa");
  assert.deepEqual(await warningsFor(["query_data_table"], { linked: ["t1"] }), []);

  const sinTablas = await warningsFor([], { tables: [] });
  assert.doesNotMatch(sinTablas[0], /tabla/);
  const sinPermiso = await warningsFor([], { linked: ["t1"], tables: null });
  assert.match(sinPermiso[0], /tiene enlazadas 1 tabla\(s\) de datos \(«t1»\)/, "sin DATA TABLES usa los códigos enlazados");
  assert.doesNotMatch((await warningsFor([], { tables: null }))[0], /tabla/, "sin permiso ni enlaces no afirma nada");
});

// ---- memoria por defecto, ejemplos con datos reales y llamadas repetidas

test("memoria del cliente por defecto: un aviso con el raíz y los especialistas sin política", async () => {
  const { api } = client({});
  const flow = sub({ allowedTools: [] });
  const r = await validateFlow(api, flow, {
    readTools: fakeTools({ memory: "default" }), rootCode: "root-1", readRootMemory: async () => null, platform: false,
  });
  assert.ok(r.warnings.some((w) => /Memoria del cliente encendida por defecto .* en el raíz, «BN · Emergencias».*attractor memory <agente> off/.test(w)));
  const off = await validateFlow(api, flow, {
    readTools: fakeTools({ memory: "off" }), rootCode: "root-1", readRootMemory: async () => ({ enabled: false }), platform: false,
  });
  assert.ok(!off.warnings.some((w) => /Memoria del cliente/.test(w)));
  const unknown = await validateFlow(api, flow, { readTools: fakeTools({ memory: "unknown" }), platform: false });
  assert.ok(!unknown.warnings.some((w) => /Memoria del cliente/.test(w)), "si no se pudo leer el perfil, no afirma nada");
});

test("ejemplos con datos reales: valores de la tabla o, sin tablas, nombres tras «por ejemplo»", async () => {
  const { realValuesIn, exampleNamesIn } = await import("../lib/flow.mjs");
  const rows = [{ agencia: "Agencia Solanda", barrio: "Solanda", telefono: "022345678" }, { agencia: "Agencia Norte", barrio: "Iñaquito" }];
  assert.deepEqual(realValuesIn("Si el cliente dice que vive en solanda, busca la agencia.", rows), ["Solanda"]);
  assert.deepEqual(realValuesIn("Pide el barrio del cliente.", rows), []);
  assert.deepEqual(exampleNamesIn("Pide el barrio, por ejemplo «La Carolina». Atiende de Lunes a viernes; ej.: Lunes."), ["La Carolina"]);

  const { api } = client({});
  const withTables = await validateFlow(api, sub({ allowedTools: [] }), {
    readTools: fakeTools({ instructions: "Ejemplo: el cliente vive en Solanda.", tables: [{ dtb_code: "t1" }] }),
    readRows: async () => rows, platform: false,
  });
  assert.ok(withTables.warnings.some((w) => /traen datos reales de sus tablas \(«Solanda»\)/.test(w)));
  const noTables = await validateFlow(api, sub({ allowedTools: [] }), {
    readTools: fakeTools({ instructions: "Pide el barrio, por ejemplo Los Ceibos.", tables: null }), platform: false,
  });
  assert.ok(noTables.warnings.some((w) => /posibles ejemplos con datos concretos .*«Los Ceibos»/.test(w)));
});

test("calculate_route: avisa de las vueltas salvo que use compare_routes", async () => {
  const { api } = client({});
  const tools = fakeTools({ tools: new Set(["calculate_route", "compare_routes"]), instructions: "Busca la agencia más cercana." });
  const solo = await validateFlow(api, sub({ allowedTools: ["calculate_route"] }), { readTools: tools, platform: false });
  assert.ok(solo.warnings.some((w) => /calculate_route calcula UNA ruta .* 6 vueltas .*worker_no_result.*Agrega compare_routes/.test(w)));
  const both = await validateFlow(api, sub({ allowedTools: ["calculate_route", "compare_routes"] }), { readTools: tools, platform: false });
  assert.ok(!both.warnings.some((w) => /calculate_route calcula/.test(w)));
  const flow = sub({ allowedTools: ["calculate_route"] });
  flow.nodes[0].limits = { maxIterations: 12 };
  const r = await validateFlow(api, flow, { readTools: tools, platform: false });
  assert.ok(r.warnings.some((w) => /12 vueltas por turno/.test(w)));
});

test("rutas: targetNodeId se toma de la arista (por condition o priority) y se avisa", async () => {
  const { syncRouterTargets } = await import("../lib/flow.mjs");
  const flow = structuredClone(FLOW);
  flow.nodes.push({ id: "n4", type: "question", label: "otro", options: ["b"] });
  flow.nodes[0].router.routes[0].priority = 0;
  flow.nodes[0].router.routes[1].priority = 1;
  flow.edges = [
    { id: "e1", from: "n1", to: "n4", condition: "emergencias" }, // cambiada: la ruta sigue en n2
    { id: "e9", from: "n1", to: "n3", priority: 1, condition: "menu (fallback)" },
    { id: "e8", from: "n1", to: "n2", condition: "error" }, // especial: no cuenta
    { id: "e2", from: "n2", to: "n1" },
  ];
  const r = syncRouterTargets(flow);
  assert.deepEqual(r.changes, [{ nodeId: "n1", key: "emergencias", edgeId: "e1", from: "n2", to: "n4" }]);
  assert.equal(r.flow.nodes[0].router.routes[0].targetNodeId, "n4");
  assert.equal(flow.nodes[0].router.routes[0].targetNodeId, "n2", "no toca el original");
  assert.deepEqual(r.issues, []);

  // Por priority solo si la arista no tiene condition y ninguna ruta va a ese nodo.
  const byPrio = structuredClone(flow);
  byPrio.edges = [{ id: "e5", from: "n1", to: "n4", priority: 1 }];
  assert.equal(syncRouterTargets(byPrio).changes[0].key, "menu");
  byPrio.edges = [{ id: "e5", from: "n1", to: "n4", priority: 1, condition: "lo demás" }];
  const named = syncRouterTargets(byPrio);
  assert.deepEqual(named.changes, [], "una condition que no es ruta no se enlaza por priority");
  assert.match(named.issues[0], /e5 tiene condition «lo demás», que no es ninguna ruta/);

  // Condition que no es ruta: aviso aunque otra ruta ya llegue a ese nodo.
  const orphan = structuredClone(FLOW);
  orphan.edges.push({ id: "e7", from: "n1", to: "n2", condition: "pagos" });
  assert.match(syncRouterTargets(orphan).issues[0], /e7 tiene condition «pagos», que no es ninguna ruta \(emergencias, menu\)/);
  // Sin condition y con destino ya cubierto por una ruta: sin aviso.
  assert.deepEqual(syncRouterTargets(FLOW).issues, []);

  const { api } = client(specialist());
  const check = await validateFlow(api, flow, { platform: false });
  assert.ok(check.warnings.some((w) => /ruta «emergencias»: targetNodeId va a n2 pero su arista e1 va a n4/.test(w)));
});

test("ruta sin targetNodeId: el error nombra el campo (local y de la plataforma)", async () => {
  const flow = structuredClone(FLOW);
  delete flow.nodes[0].router.routes[0].targetNodeId;
  assert.ok(validateFlowShape(flow).errors.some((e) => /falta router\.routes\[\]\.targetNodeId/.test(e)));
  const { api } = client({
    ...specialist(),
    "POST /api/prompt/flows/validate": () => ({ issues: [{ code: "route_without_target", severity: "error", message: "La ruta 'emergencias' no tiene nodo destino.", nodeId: "n1" }] }),
  });
  const check = await validateFlow(api, flow);
  assert.ok(check.errors.some((e) => /no tiene nodo destino\. Falta router\.routes\[\]\.targetNodeId/.test(e)));
});

test("requires («solo si»): expresión inválida, en el respaldo, o «solo si» sin requires", async () => {
  const { conditionProblem } = await import("../lib/condition.mjs");
  assert.equal(conditionProblem("shared.cliente_valido == true and not has(shared.bloqueo)"), null);
  assert.equal(conditionProblem("any_of(shared.intencion, 'agencia', 'mi_tarjeta')"), null);
  assert.match(conditionProblem("cliente_valido == true"), /¿quisiste decir shared\.cliente_valido\?/);
  assert.match(conditionProblem("shared.a && shared.b"), /usa «and»/);
  assert.match(conditionProblem("shared.a = 1"), /usa «==»/);
  assert.match(conditionProblem("foo(shared.a)"), /función no permitida: foo/);
  assert.match(conditionProblem("shared.a + 1 > 2"), /aritmética/);

  const flow = structuredClone(FLOW);
  flow.nodes[0].router.routes[0].requires = "cliente_valido == true";
  flow.nodes[0].router.routes[1].requires = "shared.x == 1"; // menu es el respaldo
  let { warnings } = validateFlowShape(flow);
  assert.ok(warnings.some((w) => /requires de la ruta «emergencias» no se puede evaluar .*BLOQUEADA/.test(w)));
  assert.ok(warnings.some((w) => /«menu» es la de respaldo .* se ignora/.test(w)));

  delete flow.nodes[0].router.routes[0].requires;
  flow.nodes[0].router.routes[0].description = "Robo, SOLO si el cliente ya está autenticado";
  ({ warnings } = validateFlowShape(flow));
  assert.ok(warnings.some((w) => /dice «solo si», pero la ruta no tiene requires/.test(w)));

  // Con la validación de la plataforma (que no revisa requires) el aviso sale igual.
  const { api } = client({ ...specialist(), "POST /api/prompt/flows/validate": () => ({ issues: [] }) });
  const check = await validateFlow(api, flow);
  assert.equal(check.source, "plataforma");
  assert.ok(check.warnings.some((w) => /dice «solo si»/.test(w)));
});

test("requires: avisa si usa una variable que ningún nodo escribe", async () => {
  const { sharedWriters } = await import("../lib/flow.mjs");
  const flow = structuredClone(FLOW);
  flow.nodes[1].subflow.outputMapping = { estado: "bloqueo" };
  flow.nodes[0].router.extractableVariables = ["motivo"];
  flow.nodes.push({ id: "n5", type: "subflow", label: "Interno", subflow: { agentId: "esp-1", workerName: "resumen", deliver: false } });
  assert.deepEqual([...sharedWriters(flow)].sort(), ["bloqueo", "handoffRequested", "handoffTarget", "motivo", "resultado_resumen"]);

  flow.nodes[0].router.routes[0].requires = "has(shared.bloqueo) and shared.motivo != null and len(shared.resultado_resumen) > 0";
  assert.ok(!validateFlowShape(flow).warnings.some((w) => /ningún nodo del lienzo escribe/.test(w)));
  flow.nodes[0].router.routes[0].requires = "shared.bloqueo == \"realizado\" and shared.cliente_valido == true";
  const w = validateFlowShape(flow).warnings.find((x) => /ningún nodo del lienzo escribe/.test(x));
  assert.match(w, /ruta «emergencias» usa shared\.cliente_valido, que ningún nodo/);
});

test("pregunta literal con opciones que otra regla limita", async () => {
  const { conditionedQuestions } = await import("../lib/flow.mjs");
  const bad = [
    'Mira los estados. La pregunta "¿crédito o débito?" SOLO existe si las dos tarjetas están "activa".',
    'Pregunta: "¿La afectada es la de crédito terminada en [c4] o la de débito terminada en [d4]?".',
  ].join("\n");
  const r = conditionedQuestions(bad);
  assert.equal(r[0].question, "¿crédito o débito?");
  assert.match(r[0].rule, /SOLO existe si/);

  // Sin regla que la limite, con la condición delante, o con «si ya lo dijo, no preguntes»: nada.
  assert.deepEqual(conditionedQuestions('Pregunta "¿Lo quiere por WhatsApp o por correo?". Si ya lo dijo, no preguntes.'), []);
  assert.deepEqual(conditionedQuestions('A) Las dos activas: pregunta "¿crédito o débito?".\nB) Una bloqueada: no la ofrezcas.'), []);
  assert.deepEqual(conditionedQuestions('Di "¿En qué ciudad se encuentra?". NUNCA preguntes la cédula.'), [], "sin opciones no cuenta");

  // En flow check, por subflow.
  const { api } = client(specialist({ answers: { instructions: bad } }));
  const check = await validateFlow(api, FLOW, { platform: false });
  assert.ok(check.warnings.some((w) => /pregunta literal «¿crédito o débito\?» y otra regla la limita/.test(w)));
});
