// Lienzo del agente: vive en el prompt, en `answers.flow_data` y una copia idéntica en
// `answers.flowData` (PUT /api/prompt toma `flow_data ?? flowData` y guarda las dos iguales; el
// runtime lee primero `flow_data`).
//
//   { version, updatedAt, nodes: [{ id, type, label, ... }], edges: [{ id, from, to, priority, condition }] }
//
// - La orquestación se activa si hay algún nodo router o subflow; agents-ai no lee design_mode.
// - PUT /api/prompt NO valida el lienzo (solo exige que nodes y edges sean listas; si no, lo
//   descarta en silencio). La validación de la plataforma está en POST /api/prompt/flows/validate.
// - Cada subflow corre con las herramientas PROPIAS de su especialista (subflow.agentId),
//   filtradas por allowedTools. Un nombre que el especialista no tiene se descarta sin avisar:
//   el modelo nunca la recibe y no queda en los registros. allowedTools vacío = ninguna
//   herramienta. La validación de la plataforma no revisa esto por especialista (compara contra
//   una sola lista), así que la CLI lo hace aquí.
// - Cada nodo subflow guarda en `agent` una COPIA del perfil del especialista (instrucciones,
//   modelo…). El runtime no la lee: usa el prompt del especialista. Pero el editor solo la
//   rellena si está vacía y, al guardar el nodo, la ESCRIBE sobre el especialista; el simulador
//   del editor también la usa. Una copia vieja puede pisar al especialista.
// - Memoria del cliente: sin política en el perfil viene ENCENDIDA (30 días) y se guarda por
//   ORGANIZACIÓN (store "cm_ident"/"cm_facts" de agents-ai): lo que recuerda un agente lo ven los
//   demás. La CLI avisa en el raíz y en cada especialista que la tengan por defecto.
// - Cada trabajador tiene 6 vueltas por turno (ORCH_WORKER_TOOL_LOOPS; node.limits.maxIterations
//   la cambia, tope 24) y una herramienta por vuelta. Si se le acaban sin resultado termina en
//   worker_no_result: calcular una ruta por agencia agota las vueltas; compare_routes compara
//   hasta 25 destinos en una llamada.
// - subflow.requiresApproval: esas herramientas se le QUITAN al trabajador hasta que un nodo
//   approval (approval.tools) las conceda en la misma ejecución. Un «sí» al especialista no
//   las concede. El editor marca así, por defecto, toda acción que no sea READ.

import { readAgent } from "./api.mjs";
import { conditionProblem, sharedVariables } from "./condition.mjs";
import { listTables, tableRows } from "./tables.mjs";
import { stableStringify, writeVerified } from "./write.mjs";

/** Tipos de nodo de la plataforma (agents-ai/agent/orchestration/schema.py). Otro tipo se lee como message. */
export const KNOWN_NODE_TYPES = [
  "greeting", "question", "message", "action", "farewell", "condition", "kb_query", "integration",
  "transfer", "router", "subflow", "approval", "parallel", "ad_source", "campaign_source",
];
const TABLE_TOOLS = ["query_data_table", "upsert_data_table_row"];
const WORKER_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
// Lo que el mensaje de la plataforma no dice.
const ROUTE_HINTS = {
  route_without_target: " Falta router.routes[].targetNodeId: el router decide con ese campo, no con la arista.",
  route_target_missing: " (router.routes[].targetNodeId)",
};
const IGNORED_PLATFORM_ISSUES = new Set(["tool_not_available", "kb_not_available", "subflow_not_found", "subflow_not_published"]);

export const MAPS_TOOLS = [
  "geocode_location", "search_nearby_places", "find_nearest_place", "calculate_route",
  "compare_routes", "get_place_details", "generate_maps_link",
];

// Herramientas de la plataforma (mcp-server ToolRegistryService + memoria del cliente de
// agents-ai) y la condición que las activa en un agente. ctx = { intg, answers, kbs, memory }.
const on = (v) => Boolean(v);
const gcp = (x) => on(x?.client_email && x?.private_key);
const handoff = (a, k) => on(a.channel_handoff?.enabled && (a.channel_handoff?.[k]?.enabled || (k === "whatsapp" && a.channel_handoff?.whatsapp?.from_voice)));
const RULES = [
  { tools: ["get_current_time", "read_document", "save_wrapup", "create_csv", "create_excel", "create_pdf", "calculate",
    "calculate_tax", "calculate_loan", "validate_identification", "validate_contact", "validate_fields", "scrape_webpage"],
    needs: "siempre disponible", test: () => true },
  // Catálogos o herramientas que el runtime agrega fuera de allowedTools: se aceptan.
  { tools: ["mostrar_catalogo", "consultar_agente", "ejecutar_codigo", "submit_worker_result"],
    needs: "no verificable desde la CLI", test: () => true },
  // Tablas que ve el agente (service-service bot-config + mcp-server): las activas del workspace
  // con agent_access distinto de none; si el prompt tiene answers.data_tables, solo esas.
  // c.tables = null si la aplicación API no puede leerlas (sin DATA TABLES): «no verificada».
  { tools: ["query_data_table"], needs: "alguna tabla de datos visible para el agente (acceso read o read_write)",
    test: (c) => c.tables?.length > 0, unknown: (c) => c.tables === null },
  { tools: ["upsert_data_table_row"], needs: "alguna tabla visible con agent_access read_write",
    test: (c) => c.tables?.some((t) => (t.dtb_agent_access ?? t.agent_access) === "read_write"), unknown: (c) => c.tables === null },
  { tools: ["send_email"], needs: "integración SMTP", test: (c) => on(c.intg.smtp?.host) },
  { tools: ["log_to_google_sheet"], needs: "integración Google Sheets", test: (c) => on(c.intg.google_sheet?.spreadsheet_id) },
  { tools: ["query_database"], needs: "integración de base de datos", test: (c) => on(c.intg.database?.connection_string) },
  { tools: ["http_request"], needs: "integración HTTP", test: (c) => on(c.intg.http_request) },
  { tools: ["send_slack_message"], needs: "integración Slack", test: (c) => on(c.intg.slack?.bot_token || c.intg.slack?.webhook_url) },
  { tools: ["list_drive_files", "upload_to_drive", "read_drive_file"], needs: "integración Google Drive", test: (c) => gcp(c.intg.google_drive) },
  { tools: ["list_calendar_events", "create_calendar_event"], needs: "integración Google Calendar", test: (c) => gcp(c.intg.google_calendar) },
  { tools: ["search_notion", "get_notion_page", "create_notion_page"], needs: "integración Notion", test: (c) => on(c.intg.notion?.token) },
  { tools: ["list_github_issues", "create_github_issue", "list_github_pull_requests"], needs: "integración GitHub", test: (c) => on(c.intg.github?.token) },
  { tools: MAPS_TOOLS, needs: "Google Maps con key", test: (c) => on(c.intg.google_maps?.api_key) },
  { tools: ["consultar_disponibilidad", "agendar_reunion"], needs: "Cal.com (api_key y event_type_id)", test: (c) => on(c.intg.cal_com?.api_key && Number(c.intg.cal_com?.event_type_id) > 0) },
  { tools: ["search_knowledge"], needs: "base de conocimiento", test: (c) => c.kbs.length > 0 },
  { tools: ["registrar_callback"], needs: "callbacks activados", test: (c) => on(c.answers.callbacks?.enabled) },
  { tools: ["notificar_equipo"], needs: "callbacks con aviso al equipo (correo o canal)",
    test: (c) => { const cb = c.answers.callbacks || {}; return on(cb.enabled && cb.notify_tool !== false && (cb.notify_emails?.length || (cb.notify_channel && cb.notify_channel !== "none"))); } },
  { tools: ["query_knowledge_graph"], needs: "grafo de conocimiento", test: (c) => on(c.answers.knowledge_graph?.enabled) },
  { tools: ["continuar_por_whatsapp"], needs: "cambio de canal a WhatsApp", test: (c) => handoff(c.answers, "whatsapp") },
  { tools: ["continuar_por_llamada"], needs: "cambio de canal a llamada", test: (c) => handoff(c.answers, "call") },
  { tools: ["enviar_por_correo"], needs: "cambio de canal a correo", test: (c) => handoff(c.answers, "email") },
  { tools: ["recall_customer", "remember_customer"], needs: "memoria del cliente encendida",
    test: (c) => c.memory?.enabled !== false && !(Array.isArray(c.memory?.useIn) && !c.memory.useIn.length) },
];
export const PLATFORM_TOOLS = Object.fromEntries(RULES.flatMap((r) => r.tools.map((t) => [t, r.needs])));

/** El mcp-server sanea los nombres de las acciones de datos así. */
export const sanitizeToolName = (s) => String(s ?? "").replace(/[^a-zA-Z0-9_-]/g, "_");

/** Lienzo guardado en el prompt (o null si el agente no tiene). Como el runtime: flow_data primero. */
export function flowOf(prompt) {
  const a = prompt?.answers || {};
  const f = a.flow_data ?? a.flowData ?? null;
  return f && typeof f === "object" ? f : null;
}

/** ¿El lienzo activa la orquestación? (hay algún router o subflow) */
export const orchestrates = (flow) => (flow?.nodes || []).some((n) => n?.type === "router" || n?.type === "subflow");

/** Quita lo que no es del lienzo (el campo `agent` que agrega `flow get`). */
export function cleanFlow(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("El lienzo debe ser un objeto JSON con nodes y edges.");
  const { agent: _agent, $schema: _schema, ...flow } = file;
  return flow;
}

/** Igualdad sin `updatedAt` (cambia en cada guardado aunque el lienzo sea el mismo). */
export function sameFlow(a, b) {
  const strip = (f) => {
    if (!f) return null;
    const { updatedAt: _u, ...rest } = f;
    return stableStringify(rest);
  };
  return strip(a) === strip(b);
}

/** Resumen de qué cambia entre dos lienzos (por nodo y por arista). */
export function diffFlow(before, after) {
  const out = [];
  const byId = (list) => new Map((list || []).map((x) => [x.id, x]));
  const bn = byId(before?.nodes);
  const an = byId(after?.nodes);
  for (const [id, n] of an) {
    if (!bn.has(id)) out.push(`+ nodo ${id} (${n.type} «${n.label ?? ""}»)`);
    else if (stableStringify(bn.get(id)) !== stableStringify(n)) {
      const keys = new Set([...Object.keys(n), ...Object.keys(bn.get(id))]);
      const changed = [...keys].filter((k) => stableStringify(n[k]) !== stableStringify(bn.get(id)[k]));
      out.push(`~ nodo ${id} «${n.label ?? ""}»: ${changed.join(", ")}`);
    }
  }
  for (const [id, n] of bn) if (!an.has(id)) out.push(`- nodo ${id} (${n.type} «${n.label ?? ""}»)`);
  const be = byId(before?.edges);
  const ae = byId(after?.edges);
  for (const [id, e] of ae) {
    if (!be.has(id)) out.push(`+ arista ${id} (${e.from} → ${e.to})`);
    else if (stableStringify(be.get(id)) !== stableStringify(e)) out.push(`~ arista ${id} (${e.from} → ${e.to})`);
  }
  for (const [id, e] of be) if (!ae.has(id)) out.push(`- arista ${id} (${e.from} → ${e.to})`);
  return out;
}

/**
 * Revisión de forma sin red (las reglas de error de la plataforma que se pueden ver localmente).
 * Con red, validateFlow usa además la validación de la plataforma.
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validateFlowShape(flow) {
  const errors = [];
  const warnings = [];
  if (!flow || typeof flow !== "object") return { errors: ["el lienzo no es un objeto"], warnings };
  // Sin listas, PUT /api/prompt descarta el lienzo en silencio.
  if (!Array.isArray(flow.nodes) || !flow.nodes.length) errors.push("nodes: falta la lista de nodos");
  if (!Array.isArray(flow.edges)) errors.push("edges: falta la lista de aristas (puede ser [])");
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const ids = new Set();
  for (const [i, n] of nodes.entries()) {
    const at = `nodo ${n?.id ?? `#${i}`}${n?.label ? ` «${n.label}»` : ""}`;
    if (!n?.id) { errors.push(`nodes[${i}]: falta id`); continue; }
    if (ids.has(n.id)) errors.push(`${at}: id repetido`);
    ids.add(n.id);
    if (!KNOWN_NODE_TYPES.includes(n.type)) warnings.push(`${at}: tipo «${n.type}» desconocido; la plataforma lo trata como «message»`);
  }
  const has = (id) => ids.has(id);
  const workers = new Map();
  const writers = sharedWriters(flow);
  for (const n of nodes) {
    const at = `nodo ${n.id}${n.label ? ` «${n.label}»` : ""}`;
    if (n.type === "router") {
      const routes = n.router?.routes || [];
      if (!routes.length) errors.push(`${at}: router sin rutas`);
      const keys = new Set();
      for (const r of routes) {
        if (keys.has(r.key)) errors.push(`${at}: ruta «${r.key}» repetida`);
        keys.add(r.key);
        if (!r.targetNodeId) errors.push(`${at}: la ruta «${r.key}» no tiene destino: falta router.routes[].targetNodeId (el router decide con ese campo; la arista no basta)`);
        else if (!has(r.targetNodeId)) errors.push(`${at}: la ruta «${r.key}» apunta a ${r.targetNodeId}, que no existe`);
        else if (r.targetNodeId === n.id) errors.push(`${at}: la ruta «${r.key}» apunta al mismo router`);
        if (!String(r.description ?? "").trim()) warnings.push(`${at}: la ruta «${r.key}» no tiene descripción (el clasificador no sabe cuándo elegirla)`);
      }
      warnings.push(...requirementWarnings(n, writers));
      if (!n.router?.fallbackRoute) errors.push(`${at}: falta fallbackRoute (la plataforma lo exige)`);
      else if (!keys.has(n.router.fallbackRoute)) errors.push(`${at}: fallbackRoute «${n.router.fallbackRoute}» no es una de sus rutas`);
      const th = n.router?.confidenceThreshold;
      if (th !== undefined && !(th >= 0 && th <= 1)) errors.push(`${at}: confidenceThreshold va de 0 a 1`);
    }
    if (n.type === "subflow") {
      const s = n.subflow || {};
      if (!s.agentId) errors.push(`${at}: subflow sin agentId (agente especialista)`);
      if (!WORKER_NAME_RE.test(s.workerName || "")) errors.push(`${at}: workerName en snake_case, p. ej. emergencias (la plataforma lo exige)`);
      else if (workers.has(s.workerName)) warnings.push(`${at}: workerName «${s.workerName}» repetido (también en ${workers.get(s.workerName)})`);
      else workers.set(s.workerName, n.id);
      if (s.returnNodeId && !has(s.returnNodeId)) errors.push(`${at}: returnNodeId ${s.returnNodeId} no existe`);
      if (s.allowedTools !== undefined && !Array.isArray(s.allowedTools)) errors.push(`${at}: allowedTools debe ser una lista`);
    }
  }
  for (const [i, e] of (Array.isArray(flow.edges) ? flow.edges : []).entries()) {
    const at = `arista ${e?.id ?? `#${i}`}`;
    if (!has(e?.from)) errors.push(`${at}: from ${e?.from ?? "(nada)"} no existe`);
    if (!has(e?.to)) errors.push(`${at}: to ${e?.to ?? "(nada)"} no existe`);
  }
  return { errors, warnings };
}

/**
 * routes[].requires («solo si»): la ruta no existe mientras no se cumpla. Lo revisa agents-ai, pero
 * POST /api/prompt/flows/validate (service-service) no: la CLI lo hace aquí.
 */
export function requirementWarnings(n, writers = null) {
  const out = [];
  const at = `nodo ${n.id}${n.label ? ` «${n.label}»` : ""}`;
  const fallback = n.router?.fallbackRoute;
  for (const r of n.router?.routes || []) {
    const req = typeof r.requires === "string" ? r.requires.trim() : r.requires;
    if (req !== undefined && req !== null && typeof req !== "string") {
      out.push(`${at}: la ruta «${r.key}» tiene requires que no es texto; debe ser una expresión como "shared.cliente_valido == true"`);
      continue;
    }
    if (req) {
      if (r.key === fallback) {
        out.push(`${at}: la ruta «${r.key}» es la de respaldo (fallbackRoute) y su requires se ignora: el respaldo siempre está disponible`);
        continue;
      }
      const why = conditionProblem(req);
      if (why) out.push(`${at}: el requires de la ruta «${r.key}» no se puede evaluar (${why}). La ruta queda BLOQUEADA siempre hasta corregirlo.`);
      else if (writers) {
        const unwritten = sharedVariables(req).filter((v) => !writers.has(v));
        if (unwritten.length) {
          out.push(`${at}: el requires de la ruta «${r.key}» usa ${unwritten.map((v) => `shared.${v}`).join(", ")}, que ningún nodo del lienzo escribe `
            + "(outputMapping de un subflow, extractableVariables de un router ni resultKey de un trabajador interno): la ruta puede quedar bloqueada para siempre. "
            + "Si la variable llega de fuera del lienzo, ignora este aviso.");
        }
      }
    } else if (r.key !== fallback && /\bs[oó]lo\s+si\b/i.test(String(r.description ?? ""))) {
      out.push(`${at}: la descripción de la ruta «${r.key}» dice «solo si», pero la ruta no tiene requires: el clasificador puede elegirla igual. `
        + "Pon esa condición en requires (una expresión como \"shared.cliente_valido == true\") para que la ruta no exista hasta que se cumpla.");
    }
  }
  return out;
}

/**
 * Variables de shared que escribe algún nodo del lienzo (agents-ai): el outputMapping de cada
 * subflow (valor = clave en shared; un trabajador no puede escribir otras), las
 * extractableVariables de cada router, el resultKey de un trabajador interno (deliver: false;
 * por defecto resultado_<workerName>) y las de traspaso que pone la plataforma.
 */
export function sharedWriters(flow) {
  const out = new Set(["handoffRequested", "handoffTarget"]);
  for (const n of flow?.nodes || []) {
    if (n?.type === "router") for (const v of n.router?.extractableVariables || []) out.add(v);
    if (n?.type === "subflow") {
      const s = n.subflow || {};
      for (const v of Object.values(s.outputMapping || {})) if (typeof v === "string" && v) out.add(v);
      if (s.deliver === false) out.add(String(s.resultKey || "").trim() || `resultado_${s.workerName}`);
    }
  }
  return out;
}

// Aristas especiales (agents-ai runtime.py): solo se toman al fallar o al agotar vueltas.
const SPECIAL_EDGE_CONDITIONS = new Set(["error", "on_error", "onerror", "fallo", "falla", "limite", "límite", "agotado", "tope", "max_iterations"]);

/**
 * Rutas del router frente a sus aristas. El router decide SOLO con routes[].targetNodeId; la
 * arista que sale del router es lo que se ve en el editor, que la enlaza con su ruta por
 * condition (= key de la ruta) o, si la arista no tiene condition, por priority (cuando ninguna ruta
 * va ya a su nodo). Una condition que no es ninguna ruta se avisa siempre. Si se cambia edges[].to sin tocar la ruta,
 * el router sigue yendo al nodo viejo.
 * @returns {{ flow, changes: Array<{nodeId, key, edgeId, from, to}>, issues: string[] }}
 *   flow con targetNodeId tomado de cada arista; issues: lo que no se pudo enlazar.
 */
export function syncRouterTargets(flow) {
  const changes = [];
  const issues = [];
  const edges = Array.isArray(flow?.edges) ? flow.edges : [];
  const nodes = (Array.isArray(flow?.nodes) ? flow.nodes : []).map((n) => {
    if (n?.type !== "router" || !Array.isArray(n.router?.routes)) return n;
    const at = `nodo ${n.id}${n.label ? ` «${n.label}»` : ""}`;
    const routes = n.router.routes;
    const out = edges.filter((e) => e?.from === n.id && !SPECIAL_EDGE_CONDITIONS.has(String(e.condition ?? "").trim().toLowerCase()));
    const byRoute = new Map(); // key → aristas
    for (const e of out) {
      const cond = String(e.condition ?? "").trim();
      const first = cond.split(/[\s(]/)[0];
      let r = routes.find((x) => x.key === cond) || (first && routes.find((x) => x.key === first));
      const edge = e.id ?? `${e.from}→${e.to}`;
      if (!r && cond) {
        // Nombra una ruta que no existe: se avisa aunque otra ruta llegue al mismo nodo, y no se
        // enlaza por priority (podría cambiar el destino de una ruta que no tiene que ver).
        issues.push(`${at}: la arista ${edge} tiene condition «${cond}», que no es ninguna ruta (${routes.map((x) => x.key).join(", ")}): el router no la usa. Pon en condition la key de su ruta.`);
        continue;
      }
      if (!r) {
        // Sin condition: si alguna ruta ya va a ese nodo, la arista está bien; si no, por priority.
        if (routes.some((x) => x.targetNodeId === e.to)) continue;
        if (e.priority != null) {
          const same = routes.filter((x) => (x.priority ?? null) === e.priority);
          if (same.length === 1) r = same[0];
        }
      }
      if (!r) { issues.push(`${at}: la arista ${edge} (sin condition, priority ${e.priority ?? "—"}) no corresponde a ninguna ruta: el router no la usa`); continue; }
      byRoute.set(r.key, [...(byRoute.get(r.key) || []), e]);
    }
    let touched = false;
    const next = routes.map((r) => {
      const es = byRoute.get(r.key) || [];
      if (!es.length) return r;
      const targets = [...new Set(es.map((e) => e.to))];
      if (targets.length > 1) { issues.push(`${at}: la ruta «${r.key}» tiene varias aristas a nodos distintos (${es.map((e) => `${e.id}→${e.to}`).join(", ")}); deja una`); return r; }
      if (r.targetNodeId === targets[0]) return r;
      changes.push({ nodeId: n.id, key: r.key, edgeId: es[0].id ?? null, from: r.targetNodeId ?? null, to: targets[0] });
      touched = true;
      return { ...r, targetNodeId: targets[0] };
    });
    return touched ? { ...n, router: { ...n.router, routes: next } } : n;
  });
  return { flow: { ...flow, nodes }, changes, issues };
}

/** Un cambio de syncRouterTargets en una línea. */
export const describeRouteSync = (c) =>
  `router ${c.nodeId}, ruta «${c.key}»: targetNodeId ${c.from ?? "(vacío)"} → ${c.to} (como la arista ${c.edgeId ?? "sin id"})`;

/**
 * Herramientas que recibe un agente: sus acciones de datos (nombre saneado) y las de la
 * plataforma cuya condición cumple.
 * @returns {{ name, tools: Set<string>, missingWhy: (tool) => string|null }}
 */
/**
 * Tablas del workspace, una sola lectura por revisión. null si no se pueden leer (p. ej. sin permiso).
 * @returns {() => Promise<Array|null>}
 */
export function tablesLoader(api, workspace) {
  let p = null;
  // Sin permiso (403) u otro error: las herramientas de tablas quedan «sin verificar», no se
  // bloquea la revisión del especialista.
  return () => (p ??= listTables(api, workspace).catch(() => null));
}

/** Códigos de las tablas enlazadas al agente (answers.data_tables); vacío = ve todas las del workspace. */
const linkedTables = (answers) => (Array.isArray(answers?.data_tables) ? answers.data_tables : [])
  .map((x) => String(x?.code ?? x ?? "").trim()).filter(Boolean);

/** Tablas que ve el agente, o null si no se pueden leer. */
export function visibleTables(all, answers = {}) {
  if (all == null) return null;
  const active = all.filter((t) => (t.dtb_status ?? t.status ?? 1) !== 0 && (t.dtb_agent_access ?? t.agent_access ?? "read") !== "none");
  const selected = linkedTables(answers);
  return selected.length ? active.filter((t) => selected.includes(t.dtb_code ?? t.code)) : active;
}

/** readTools con caché por especialista y una sola lectura de tablas. */
export function toolReader(api, { workspace } = {}) {
  const cache = new Map();
  const loadTables = tablesLoader(api, workspace);
  return (code) => {
    if (!cache.has(code)) cache.set(code, agentTools(api, code, { loadTables }));
    return cache.get(code);
  };
}

export async function agentTools(api, serviceCode, { loadTables = tablesLoader(api) } = {}) {
  const { service, prompt } = await readAgent(api, serviceCode);
  const tools = new Set();
  const permissions = new Map(); // herramienta → READ | WRITE | DELETE | EXTERNAL_ACTION
  for (const d of prompt?.dataactions || []) {
    if (d && typeof d === "object" && (d.status === 0 || d.enabled === false)) continue;
    let name = typeof d === "object" ? d?.name : null;
    let permission = typeof d === "object" ? d?.permission : null;
    if (!name || !permission) {
      const code = typeof d === "string" ? d : d?.code;
      if (code) {
        try {
          const full = await api("GET", `/data-action/${code}`);
          name ||= full?.name;
          permission ||= full?.permission;
        } catch { /* sin permiso: se omite */ }
      }
    }
    if (!name) continue;
    tools.add(sanitizeToolName(name));
    if (permission) permissions.set(sanitizeToolName(name), String(permission).toUpperCase());
  }
  let memory = null;
  let memoryRead = true;
  try {
    memory = (await api("GET", `/service/${serviceCode}/profile`))?.profile?.memoryPolicy?.customer ?? null;
  } catch { memoryRead = false; /* sin perfil legible: para las herramientas, el valor por defecto (encendida) */ }
  const answers = prompt?.answers || {};
  const tables = visibleTables(await loadTables(), answers);
  const ctx = { intg: service.integrations || {}, answers, kbs: service.kbs || [], memory, tables };
  const unverified = new Set();
  for (const r of RULES) {
    if (r.unknown?.(ctx)) r.tools.forEach((t) => { tools.add(t); unverified.add(t); });
    else if (r.test(ctx)) r.tools.forEach((t) => tools.add(t));
  }
  // upsert_data_table_row escribe aunque no sea una acción de datos.
  if (tools.has("upsert_data_table_row")) permissions.set("upsert_data_table_row", "WRITE");
  const instructions = typeof ctx.answers.instructions === "string" ? ctx.answers.instructions : null;
  return { name: service.name, tools, permissions, instructions, unverified, tables, linkedTables: linkedTables(answers), memory: memoryRead ? memoryState(memory) : "unknown" };
}

/**
 * Tablas del especialista que el nodo no le deja usar (sin query_data_table ni
 * upsert_data_table_row en allowedTools), o null. Con otras herramientas autorizadas solo cuenta
 * las enlazadas a propósito: sin enlace ve todas las del workspace y puede no necesitarlas.
 */
function unusableTables(agent, allowed) {
  if (allowed.some((t) => TABLE_TOOLS.includes(sanitizeToolName(t)))) return null;
  const linked = agent.linkedTables || [];
  if (allowed.length && !linked.length) return null;
  // Sin permiso DATA TABLES solo se conocen los códigos enlazados.
  const names = agent.tables ? agent.tables.map((t) => t.dtb_name ?? t.name ?? t.dtb_code ?? t.code) : linked;
  if (!names.length) return null;
  const writable = agent.tables?.some((t) => (t.dtb_agent_access ?? t.agent_access) === "read_write");
  return `«${agent.name}» ${linked.length ? "tiene enlazadas" : "ve"} ${names.length} tabla(s) de datos `
    + `(${names.slice(0, 5).map((n) => `«${n}»`).join(", ")}${names.length > 5 ? "…" : ""}) y no podrá consultarlas desde este nodo. `
    + `Agrega query_data_table a allowedTools${writable ? " (y upsert_data_table_row si debe escribir en ellas)" : ""}`;
}

/** Estado de la memoria del cliente según memoryPolicy.customer (null = sin política). */
export function memoryState(customer) {
  if (customer == null) return "default";
  if (customer.enabled === false || (Array.isArray(customer.useIn) && !customer.useIn.length)) return "off";
  return "on";
}

/** Lector de filas de tabla con caché (para buscar datos reales en las instrucciones). */
export function rowsReader(api) {
  const cache = new Map();
  return (code) => {
    if (!cache.has(code)) cache.set(code, tableRows(api, code).catch(() => null));
    return cache.get(code);
  };
}

const foldText = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * Valores reales de las tablas que aparecen en las instrucciones (palabra completa, ≥ 5
 * caracteres, sin números sueltos). El modelo repite esos ejemplos como si los hubiera dicho el
 * cliente.
 */
export function realValuesIn(instructions, rows) {
  const text = ` ${foldText(instructions).replace(/[^a-z0-9ñ]+/g, " ")} `;
  const hits = new Set();
  for (const row of rows || []) {
    for (const v of Object.values(row || {})) {
      if (typeof v !== "string") continue;
      const value = v.trim();
      const key = foldText(value).replace(/[^a-z0-9ñ]+/g, " ").trim();
      if (key.length < 5 || /^[\d ]+$/.test(key)) continue;
      if (text.includes(` ${key} `)) hits.add(value);
    }
  }
  return [...hits];
}

// Palabras con mayúscula que no son datos del negocio (días, meses, saludos, palabras de inicio).
const COMMON_NAMES = new Set(("lunes martes miercoles jueves viernes sabado domingo enero febrero marzo abril mayo junio julio "
  + "agosto septiembre setiembre octubre noviembre diciembre hola buenos buenas gracias cliente usuario si no el la los las un una").split(" "));

/** Sin tablas: nombres propios dados como ejemplo («por ejemplo La Carolina», «ej.: "Agencia Norte"»). */
export function exampleNamesIn(instructions) {
  const hits = new Set();
  const re = /(?:por ejemplo|p\. ?ej\.?|ej\.|ejemplo)\s*[:,(]?\s*[«"“']?((?:[A-ZÁÉÍÓÚÑ][\wáéíóúñ.-]*)(?:\s+(?:de|del|la|las|los|y)?\s*[A-ZÁÉÍÓÚÑ][\wáéíóúñ.-]*)*)/g;
  for (const m of String(instructions ?? "").matchAll(re)) {
    const name = m[1].replace(/[.-]+$/, "").trim();
    const words = foldText(name).split(/\s+/);
    if (name.length >= 4 && !words.every((w) => COMMON_NAMES.has(w) || ["de", "del", "y"].includes(w))) hits.add(name);
  }
  return [...hits];
}

const LIMITING_RE = /\b(s[oó]lo|[uú]nicamente)\s+(existe|si|cuando|se\s+hace|aplica)\b|\bnunca\s+(preguntes|ofrezcas|digas|uses|hagas)\b|\bno\s+(preguntes|ofrezcas)\b|\b(salvo|excepto)\s+(que|si|cuando)\b/i;
const QUESTION_STOP = new Set(["usted", "desea", "quiere", "tarjeta", "terminada", "cual", "cuál", "esta", "este", "para", "como", "cómo", "sobre", "tiene"]);
const foldWord = (w) => w.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * Preguntas literales con opciones («¿… o …?», entre comillas) que otra regla de las mismas
 * instrucciones limita («SOLO existe si», «NUNCA preguntes», «salvo que»…). El modelo tiende a
 * copiar la pregunta literal y saltarse la condición.
 * @returns {Array<{ question: string, rule: string }>}
 */
export function conditionedQuestions(instructions) {
  const text = String(instructions ?? "");
  // Oraciones (sin cortar dentro de comillas: el punto de «¿…?» no termina la oración).
  // Cada oración con su párrafo: la regla está en la oración; el tema puede estar en el párrafo.
  const sentences = text.split(/\n+/).flatMap((l) => l.split(/(?<=[.!])\s+(?=[A-ZÁÉÍÓÚÑ¿"“«])/).map((s) => ({ s, p: l })));
  const found = new Map();
  for (const line of text.split(/\n+/)) {
    for (const m of line.matchAll(/["“«]\s*(¿[^"”»?]{3,200}\?)\s*["”»]/g)) {
      const q = m[1].replace(/\s+/g, " ").trim();
      if (!/\so\s/i.test(q)) continue; // solo preguntas que ofrecen opciones
      // Ya va con su condición delante («A) Las dos activas: pregunta "…"», «Si …, pregunta "…"»).
      const before = line.slice(0, m.index);
      if (/^\s*([A-Z]|\d+)\)\s|\bsi\s|\bcuando\s/i.test(before) && !LIMITING_RE.test(before)) continue;
      const key = foldWord(q);
      if (found.has(key)) continue;
      const words = [...new Set((q.match(/[\p{L}]{4,}/gu) || []).map(foldWord).filter((w) => !QUESTION_STOP.has(w)))];
      for (const { s: sentence, p: paragraph } of sentences) {
        if (!LIMITING_RE.test(sentence)) continue;
        const sw = foldWord(sentence);
        // «Si ya lo dijo, no preguntes» no limita la pregunta: evita repetirla.
        if (/\bya\s+(lo\s+|la\s+)?(dijo|indico|menciono|respondio|eligio|dio)\b/.test(sw)) continue;
        const quotes = sw.includes(key);
        const aboutAsking = /pregunt|ofrec|ofrezc/.test(sw);
        const pw = foldWord(paragraph);
        const shared = words.filter((w) => pw.includes(w));
        if (quotes || (aboutAsking && shared.length >= Math.min(2, words.length))) {
          found.set(key, { question: q, rule: sentence.trim().replace(/\s+/g, " ").slice(0, 160) });
          break;
        }
      }
    }
  }
  return [...found.values()];
}

/** ¿Las instrucciones piden confirmar con el cliente antes de actuar? (heurística) */
export const asksConfirmation = (text) =>
  /confirm|¿(lo |la )?(deseas|quieres|procedo|seguimos)|pide (un )?«?s[ií]»?|antes de (registrar|guardar|bloquear|crear|enviar|cancelar|pagar)/i.test(String(text ?? ""));

const sameText = (a, b) => String(a ?? "").replace(/\r\n/g, "\n").trim() === String(b ?? "").replace(/\r\n/g, "\n").trim();

/**
 * Validación de la plataforma (POST /api/prompt/flows/validate): { issues: [{code, severity, message, nodeId}] }.
 * null si el endpoint no está disponible.
 */
export async function platformValidate(api, flow) {
  try {
    const r = await api("POST", "/prompt/flows/validate", { json: { flow } });
    return Array.isArray(r?.issues) ? r.issues : null;
  } catch {
    return null;
  }
}

/**
 * Revisión completa: la de la plataforma (o la local si no responde) + cada subflow contra su
 * especialista (que exista y que tenga cada herramienta de allowedTools).
 * @returns {Promise<{ errors, warnings, infos, subflows, source: "plataforma"|"local" }>}
 */
export async function validateFlow(api, flow, {
  workspace, readTools = toolReader(api, { workspace }), readRows = rowsReader(api), rootCode = null, platform = true,
  readRootMemory = async (code) => (await api("GET", `/service/${code}/profile`))?.profile?.memoryPolicy?.customer ?? null,
} = {}) {
  const local = validateFlowShape(flow);
  const errors = [];
  const warnings = [];
  const infos = [];
  const issues = platform && !local.errors.some((e) => /^(nodes|edges):/.test(e)) ? await platformValidate(api, flow) : null;
  const label = (id) => {
    const n = (flow?.nodes || []).find((x) => x.id === id);
    return n ? ` [${n.id}${n.label ? ` «${n.label}»` : ""}]` : "";
  };
  if (issues) {
    for (const i of issues) {
      // Sin availableTools la plataforma no revisa herramientas; la CLI lo hace por especialista.
      // subflow_not_found/not_published: este endpoint busca el agentId entre flujos publicados
      // por código de PROMPT, no de agente, y los da por inexistentes aunque existan (al publicar
      // la plataforma no los rechaza). La CLI lee cada especialista por su cuenta.
      if (IGNORED_PLATFORM_ISSUES.has(i.code)) continue;
      const hint = ROUTE_HINTS[i.code] ?? "";
      const msg = `${i.message}${hint}${i.nodeId ? label(i.nodeId) : ""}`;
      (i.severity === "error" ? errors : i.severity === "warning" ? warnings : infos).push(msg);
    }
  } else {
    errors.push(...local.errors);
    warnings.push(...local.warnings);
  }
  // requires: la validación de la plataforma no lo revisa (ver requirementWarnings).
  if (issues) for (const n of (flow?.nodes || []).filter((x) => x?.type === "router")) warnings.push(...requirementWarnings(n, sharedWriters(flow)));
  // Ruta y arista apuntando a nodos distintos: la plataforma no lo revisa.
  const sync = syncRouterTargets(flow);
  for (const c of sync.changes) {
    warnings.push(`router ${c.nodeId}, ruta «${c.key}»: targetNodeId va a ${c.from ?? "(vacío)"} pero su arista ${c.edgeId ?? ""} va a ${c.to}. `
      + "El router usa targetNodeId; flow apply lo copia de la arista.");
  }
  warnings.push(...sync.issues);

  const subflows = [];
  const cache = new Map();
  const granted = new Set((flow?.nodes || []).filter((x) => x?.type === "approval").flatMap((x) => x.approval?.tools || []));
  for (const n of (flow?.nodes || []).filter((x) => x?.type === "subflow" && x.subflow?.agentId)) {
    const s = n.subflow;
    const at = `subflow ${n.id} «${n.label ?? s.workerName ?? ""}»`;
    if (rootCode && s.agentId === rootCode) { errors.push(`${at}: el especialista es el mismo agente raíz`); continue; }
    if (!cache.has(s.agentId)) cache.set(s.agentId, await readTools(s.agentId).catch((err) => ({ error: err })));
    const agent = cache.get(s.agentId);
    if (agent.error) {
      errors.push(`${at}: el especialista ${s.agentId}${s.agentName ? ` («${s.agentName}»)` : ""} no se pudo leer (${agent.error.status === 404 ? "no existe" : agent.error.message})`);
      continue;
    }
    if (s.agentName && s.agentName !== agent.name) warnings.push(`${at}: agentName «${s.agentName}» no coincide con el especialista «${agent.name}»`);
    const allowed = s.allowedTools || [];
    const noTables = unusableTables(agent, allowed);
    if (!allowed.length) warnings.push(`${at}: sin allowedTools el especialista no recibe ninguna herramienta dentro del lienzo${noTables ? `. ${noTables}` : ""}`);
    else if (noTables) warnings.push(`${at}: allowedTools no incluye herramientas de tablas. ${noTables}`);
    const missing = [];
    for (const t of allowed) {
      if (agent.tools.has(sanitizeToolName(t))) continue;
      missing.push(t in PLATFORM_TOOLS
        ? `${t} (herramienta de la plataforma: «${agent.name}» no tiene ${PLATFORM_TOOLS[t]})`
        : `${t} (no es una acción de datos de «${agent.name}» ni una herramienta de la plataforma)`);
    }
    for (const m of missing) {
      errors.push(`${at}: allowedTools incluye ${m}. La plataforma la descarta sin avisar: el subflow no podrá usarla.`);
    }
    const unverified = allowed.filter((t) => agent.unverified?.has(t));
    if (unverified.length) {
      warnings.push(`${at}: ${unverified.join(", ")} sin verificar: la aplicación API no puede leer las tablas de datos `
        + "(módulo DATA TABLES), así que no se sabe si «" + agent.name + "» ve alguna tabla"
        + (unverified.includes("upsert_data_table_row") ? " con agent_access read_write" : "") + ". Si no la ve, el subflow no la recibe.");
    }

    // Herramientas que exigen autorización: sin un nodo approval que las conceda, nunca se ejecutan.
    const gated = (s.requiresApproval || []).filter((t) => allowed.includes(t));
    for (const t of gated.filter((x) => !granted.has(x))) {
      errors.push(`${at}: «${t}» está en requiresApproval y ningún nodo approval la concede (approval.tools). `
        + "El trabajador nunca la recibe, aunque el cliente diga «sí». Quítala de requiresApproval si la "
        + "confirmación la pide el especialista, o pon un nodo approval con esa herramienta antes del subflow.");
    }
    // Escritura + confirmación en las instrucciones: el «sí» llega en OTRO turno (needs_input).
    const writes = allowed.filter((t) => agent.permissions?.get(sanitizeToolName(t)) && agent.permissions.get(sanitizeToolName(t)) !== "READ");
    if (writes.length && asksConfirmation(agent.instructions)) {
      warnings.push(`${at}: «${agent.name}» pide confirmación antes de usar ${writes.map((t) => `${t} (${agent.permissions.get(sanitizeToolName(t))})`).join(", ")}. `
        + "Dentro del lienzo la pregunta debe cerrar el turno (needs_input) y la herramienta corre en el turno del «sí»"
        + `${gated.some((t) => writes.includes(t)) ? "; además está en requiresApproval (ver error)" : ""}. `
        + "Pruébalo con dos turnos en la misma conversación y expect.called_tool en el segundo.");
    }

    // Copia de las instrucciones en el nodo (node.agent): la usa y la escribe el editor.
    const copy = n.agent?.instructions;
    const stale = typeof copy === "string" && agent.instructions != null && !sameText(copy, agent.instructions);
    if (stale) {
      warnings.push(`${at}: la copia de instrucciones del nodo (agent.instructions) es distinta de las de «${agent.name}». `
        + "El runtime usa las del especialista, pero si alguien guarda este nodo en el editor la copia vieja se escribe "
        + "sobre el especialista. Actualízala con: attractor flow apply <lienzo> --refresh-agents");
    }
    // Herramientas de una llamada por elemento: con varias agencias se acaban las vueltas.
    if (allowed.includes("calculate_route")) {
      const loops = Math.min(Number(n.limits?.maxIterations) || 6, 24);
      const prefersCompare = allowed.includes("compare_routes") && !/calculate_route/.test(agent.instructions ?? "");
      if (!prefersCompare) {
        warnings.push(`${at}: calculate_route calcula UNA ruta por llamada y el especialista tiene ${loops} vueltas por turno `
          + "(una herramienta por vuelta). Si compara varias agencias o puntos, se queda sin vueltas y termina en worker_no_result. "
          + (allowed.includes("compare_routes")
            ? "Sus instrucciones nombran calculate_route: pídele compare_routes para comparar varios destinos."
            : "Agrega compare_routes a allowedTools (hasta 25 destinos en una llamada) y pídelo en sus instrucciones.")
          + " También puedes subir limits.maxIterations del nodo (tope 24).");
      }
    }

    // Ejemplos con datos reales en las instrucciones: el modelo los repite como si fueran del cliente.
    if (agent.instructions) {
      if (agent.tables) {
        const hits = [];
        for (const t of agent.tables) {
          const rows = await readRows(t.dtb_code ?? t.code);
          if (rows) hits.push(...realValuesIn(agent.instructions, rows));
        }
        if (hits.length) {
          warnings.push(`${at}: las instrucciones de «${agent.name}» traen datos reales de sus tablas `
            + `(${[...new Set(hits)].slice(0, 6).map((h) => `«${h}»`).join(", ")}). El modelo los repite como si el cliente los hubiera dicho: `
            + "usa marcadores como <barrio> o <agencia> en los ejemplos.");
        }
      } else {
        const names = exampleNamesIn(agent.instructions);
        if (names.length) {
          warnings.push(`${at}: posibles ejemplos con datos concretos en las instrucciones de «${agent.name}» `
            + `(${names.slice(0, 6).map((h) => `«${h}»`).join(", ")}). Si son agencias, barrios u otros datos reales, el modelo los `
            + "repite como si el cliente los hubiera dicho: usa marcadores como <barrio>. (Sin permiso DATA TABLES no se pueden comparar con las tablas.)");
        }
      }
    }
    // Pregunta literal con opciones que otra regla limita: el modelo copia la pregunta.
    for (const c of conditionedQuestions(agent.instructions).slice(0, 3)) {
      warnings.push(`${at}: las instrucciones de «${agent.name}» dan la pregunta literal «${c.question}» y otra regla la limita `
        + `(«${c.rule}»). El modelo tiende a copiar la pregunta y saltarse la condición. Deja solo la frase de cada caso, con la `
        + "condición justo antes y sin la pregunta general entre comillas, o separa los casos en ramas del lienzo (nodo condition).");
    }
    subflows.push({ id: n.id, label: n.label, agent: agent.name, agentId: s.agentId, allowed, available: [...agent.tools].sort(), missing, stale, unverified, memory: agent.memory });
  }

  // Memoria del cliente encendida por defecto (sin política) en el raíz y en los especialistas.
  const byDefault = [];
  if (rootCode) {
    const root = await readRootMemory(rootCode).then((c) => memoryState(c), () => null);
    if (root === "default") byDefault.push("el raíz");
  }
  for (const sf of subflows) if (sf.memory === "default" && !byDefault.includes(`«${sf.agent}»`)) byDefault.push(`«${sf.agent}»`);
  if (byDefault.length) {
    warnings.push(`Memoria del cliente encendida por defecto (sin política configurada) en ${byDefault.join(", ")}: recuerda 30 días entre `
      + "conversaciones y se guarda por organización, así que un agente ve lo que recordó otro y, en pruebas, puede mezclar datos "
      + "de clientes distintos. Apágala con attractor memory <agente> off (--especialistas para todo el lienzo) o configúrala en spec.memory.");
  }
  return { errors, warnings, infos, subflows, source: issues ? "plataforma" : "local" };
}

/**
 * Copia en cada subflow (node.agent.instructions) las instrucciones actuales de su especialista.
 * Solo toca nodos que ya tienen copia (`agent`) y cuyas instrucciones difieren.
 * @returns {Promise<{ flow, refreshed: string[] }>}
 */
export async function refreshAgentCopies(flow, readTools) {
  const refreshed = [];
  const cache = new Map();
  const nodes = [];
  for (const n of flow?.nodes || []) {
    const code = n?.type === "subflow" ? n.subflow?.agentId : null;
    if (!code || !n.agent || typeof n.agent !== "object") { nodes.push(n); continue; }
    if (!cache.has(code)) cache.set(code, await readTools(code).catch(() => null));
    const agent = cache.get(code);
    if (!agent || agent.instructions == null || sameText(n.agent.instructions, agent.instructions)) { nodes.push(n); continue; }
    refreshed.push(`${n.id} «${n.label ?? n.subflow.workerName ?? ""}» ← ${agent.name}`);
    nodes.push({ ...n, agent: { ...n.agent, instructions: agent.instructions } });
  }
  return { flow: { ...flow, nodes }, refreshed };
}

/** Códigos de los especialistas del lienzo (para buscar sus registros de herramientas). */
export const specialistCodes = (flow) => [...new Set((flow?.nodes || []).map((n) => n?.subflow?.agentId).filter(Boolean))];

/**
 * Guarda el lienzo en el prompt (flowData y flow_data iguales) y lo relee para confirmarlo.
 * PUT /api/prompt reconstruye answers completo: se reenvía todo lo guardado más el lienzo.
 */
export async function saveFlow(api, promptCode, flow, { log = () => {}, delayMs = 2000, sleep, now = () => new Date().toISOString() } = {}) {
  const current = await api("GET", `/prompt/${promptCode}`);
  const next = { ...flow, updatedAt: now() };
  const body = { answers: { ...(current.answers || {}), flowData: next, flow_data: next } };
  if (current.name) body.name = current.name;
  const { updatedAt: _u, ...expectedFlow } = next;
  return writeVerified({
    label: "Lienzo",
    write: () => api("PUT", `/prompt/${promptCode}`, { json: body }),
    read: () => api("GET", `/prompt/${promptCode}`),
    expected: { answers: { flowData: expectedFlow, flow_data: expectedFlow } },
    log, delayMs, ...(sleep ? { sleep } : {}),
  });
}
