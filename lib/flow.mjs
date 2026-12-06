// Lienzo del agente (modo flujo/híbrido): vive en el prompt, en `answers.flowData` y una copia
// idéntica en `answers.flow_data`. Ambas se guardan siempre iguales.
//
//   { version, updatedAt, nodes: [{ id, type, label, ... }], edges: [{ id, from, to, priority, condition }] }
//
// Tipos de nodo conocidos: router (router.routes[].targetNodeId, fallbackRoute), subflow
// (subflow.agentId = agente especialista, allowedTools, returnNodeId), transfer, farewell,
// question. Un subflow solo puede usar las herramientas que su especialista tiene: un nombre en
// allowedTools que el especialista no tiene falla en ejecución con «La herramienta 'X' no está
// disponible en este agente» y no deja rastro en los registros de herramientas.

import { readAgent } from "./api.mjs";
import { stableStringify, writeVerified } from "./write.mjs";

export const KNOWN_NODE_TYPES = ["router", "subflow", "transfer", "farewell", "question"];

/** Herramientas de la plataforma y qué necesita tener el agente para que estén disponibles. */
export const MAPS_TOOLS = [
  "geocode_location", "search_nearby_places", "find_nearest_place",
  "calculate_route", "get_place_details", "generate_maps_link",
];
export const PLATFORM_TOOLS = {
  query_data_table: "tablas de datos enlazadas",
  search_knowledge: "base de conocimiento",
  ...Object.fromEntries(MAPS_TOOLS.map((t) => [t, "Google Maps con key"])),
};

/** Lienzo guardado en el prompt (o null si el agente no tiene). */
export function flowOf(prompt) {
  const a = prompt?.answers || {};
  const f = a.flowData ?? a.flow_data ?? null;
  return f && typeof f === "object" ? f : null;
}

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
 * Revisión de forma, sin red: ids únicos, aristas y rutas que apuntan a nodos que existen,
 * fallbackRoute entre las rutas, subflows con agentId.
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validateFlowShape(flow) {
  const errors = [];
  const warnings = [];
  if (!flow || typeof flow !== "object") return { errors: ["el lienzo no es un objeto"], warnings };
  if (!Array.isArray(flow.nodes) || !flow.nodes.length) errors.push("nodes: falta la lista de nodos");
  if (flow.edges !== undefined && !Array.isArray(flow.edges)) errors.push("edges debe ser una lista");
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const ids = new Set();
  for (const [i, n] of nodes.entries()) {
    const at = `nodo ${n?.id ?? `#${i}`}${n?.label ? ` «${n.label}»` : ""}`;
    if (!n?.id) { errors.push(`nodes[${i}]: falta id`); continue; }
    if (ids.has(n.id)) errors.push(`${at}: id repetido`);
    ids.add(n.id);
    if (!KNOWN_NODE_TYPES.includes(n.type)) warnings.push(`${at}: tipo «${n.type}» desconocido para la CLI (no se revisa)`);
  }
  const has = (id) => ids.has(id);
  for (const n of nodes) {
    const at = `nodo ${n.id}${n.label ? ` «${n.label}»` : ""}`;
    if (n.type === "router") {
      const routes = n.router?.routes || [];
      if (!routes.length) errors.push(`${at}: router sin rutas`);
      const keys = new Set();
      for (const r of routes) {
        if (keys.has(r.key)) errors.push(`${at}: ruta «${r.key}» repetida`);
        keys.add(r.key);
        if (!has(r.targetNodeId)) errors.push(`${at}: la ruta «${r.key}» apunta a ${r.targetNodeId ?? "(nada)"}, que no existe`);
        if (!String(r.description ?? "").trim()) warnings.push(`${at}: la ruta «${r.key}» no tiene descripción (el clasificador no sabe cuándo elegirla)`);
      }
      if (n.router?.fallbackRoute && !keys.has(n.router.fallbackRoute)) {
        errors.push(`${at}: fallbackRoute «${n.router.fallbackRoute}» no es una de sus rutas`);
      }
    }
    if (n.type === "subflow") {
      const s = n.subflow || {};
      if (!s.agentId) errors.push(`${at}: subflow sin agentId (agente especialista)`);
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
 * Herramientas que tiene un agente: sus acciones de datos y las de la plataforma que tiene
 * activas (tablas → query_data_table, KB → search_knowledge, Maps con key → herramientas de Maps).
 * @returns {{ name, tools: Set<string>, scrape: boolean }}
 */
export async function agentTools(api, serviceCode) {
  const { service, prompt } = await readAgent(api, serviceCode);
  const tools = new Set();
  for (const d of prompt?.dataactions || []) {
    let name = typeof d === "object" ? d?.name : null;
    if (!name) {
      const code = typeof d === "string" ? d : d?.code;
      if (code) {
        try { name = (await api("GET", `/data-action/${code}`))?.name; } catch { /* sin permiso: se omite */ }
      }
    }
    if (name) tools.add(name);
  }
  if ((prompt?.answers?.data_tables || []).length) tools.add("query_data_table");
  if ((service.kbs || []).length) tools.add("search_knowledge");
  if (service.integrations?.google_maps?.api_key) MAPS_TOOLS.forEach((t) => tools.add(t));
  return { name: service.name, tools, scrape: Boolean(service.integrations?.scrape?.allow_hosts?.length) };
}

/**
 * Revisión completa: forma + cada subflow contra su especialista (que exista y que tenga cada
 * herramienta de allowedTools).
 * @returns {Promise<{ errors: string[], warnings: string[], subflows: Array }>}
 */
export async function validateFlow(api, flow, { readTools = (code) => agentTools(api, code) } = {}) {
  const { errors, warnings } = validateFlowShape(flow);
  const subflows = [];
  const cache = new Map();
  for (const n of (flow?.nodes || []).filter((x) => x?.type === "subflow" && x.subflow?.agentId)) {
    const s = n.subflow;
    const at = `subflow ${n.id} «${n.label ?? s.workerName ?? ""}»`;
    if (!cache.has(s.agentId)) {
      cache.set(s.agentId, await readTools(s.agentId).catch((err) => ({ error: err })));
    }
    const agent = cache.get(s.agentId);
    if (agent.error) {
      errors.push(`${at}: el especialista ${s.agentId}${s.agentName ? ` («${s.agentName}»)` : ""} no se pudo leer (${agent.error.status === 404 ? "no existe" : agent.error.message})`);
      continue;
    }
    if (s.agentName && s.agentName !== agent.name) warnings.push(`${at}: agentName «${s.agentName}» no coincide con el especialista «${agent.name}»`);
    const missing = [];
    for (const t of s.allowedTools || []) {
      if (agent.tools.has(t)) continue;
      if (t in PLATFORM_TOOLS) {
        missing.push(`${t} (herramienta de la plataforma: el especialista no tiene ${PLATFORM_TOOLS[t]})`);
      } else if (agent.scrape) {
        warnings.push(`${at}: «${t}» no es una acción de datos de «${agent.name}»; si no es la herramienta de web scraping, fallará`);
      } else {
        missing.push(`${t} (no es una acción de datos de «${agent.name}» ni una herramienta de la plataforma)`);
      }
    }
    for (const m of missing) {
      errors.push(`${at}: allowedTools incluye ${m}. En ejecución daría «La herramienta no está disponible en este agente».`);
    }
    subflows.push({ id: n.id, label: n.label, agent: agent.name, agentId: s.agentId, allowed: s.allowedTools || [], available: [...agent.tools].sort(), missing });
  }
  return { errors, warnings, subflows };
}

/**
 * Guarda el lienzo en el prompt (flowData y flow_data iguales) y lo relee para confirmarlo.
 * Conserva el resto de answers y reenvía el nombre del prompt.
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
