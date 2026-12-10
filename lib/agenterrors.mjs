// Tablero «Errores del agente»: GET /api/agent-errors/{activity,conversations,flows}.
// Tres resúmenes independientes de lo que ya registran logging-service (turnos fallidos,
// herramientas y acciones de datos), conversations-service (voz y router sin ruta) y flow-service
// (nodos de flujos guiados). Query: startDate, endDate (ISO; por defecto 7 días, máximo 92),
// serviceId y tz (solo corta los días). Exige AGENT ERRORS (leer) en el rol de la aplicación API;
// el gateway acota siempre a la organización del token. `serviceId` filtra por UN agente: las
// herramientas de un especialista del lienzo quedan con el especialista, así que con lienzo se
// consulta cada agente.

export const SECTIONS = ["activity", "conversations", "flows"];
// Clave que todo resumen válido de cada sección trae.
const SHAPE = { activity: "turns", conversations: "router", flows: "executions" };

const PERMISSION = "La aplicación API no tiene permiso para leer los errores del agente: agrega AGENT ERRORS (leer) a su rol (Roles → grupo «Agentes e IA»).";

/**
 * Los tres resúmenes de un agente (o de toda la organización sin `serviceCode`). Si una sección
 * falla, las otras se devuelven igual y el motivo queda en `missing`. Con 403 en las tres lanza
 * el error de permiso.
 * @returns {Promise<{activity, conversations, flows, missing: {section, error}[]}>}
 */
export async function fetchAgentErrors(api, { serviceCode, since, until, tz } = {}) {
  const out = { activity: null, conversations: null, flows: null, missing: [] };
  let denied = 0;
  for (const section of SECTIONS) {
    const q = new URLSearchParams();
    if (since) q.set("startDate", since);
    if (until) q.set("endDate", until);
    if (serviceCode) q.set("serviceId", serviceCode);
    if (tz && section !== "conversations") q.set("tz", tz);
    const qs = q.toString();
    try {
      const data = await api("GET", `/agent-errors/${section}${qs ? `?${qs}` : ""}`);
      // Un servicio sin la ruta desplegada puede responder 200 con una página HTML: no es un resumen.
      if (!data || typeof data !== "object" || !data[SHAPE[section]]) {
        out.missing.push({ section, error: "el servicio no devolvió un resumen (¿está desplegado con esta función?)" });
        continue;
      }
      out[section] = data;
    } catch (err) {
      if (err.status === 403) denied++;
      // Un rango inválido (400) falla igual en las tres: se informa una vez, tal cual.
      if (err.status === 400) throw err;
      out.missing.push({ section, error: err.message });
    }
  }
  if (denied === SECTIONS.length) {
    const e = new Error(PERMISSION);
    e.status = 403;
    throw e;
  }
  return out;
}

const n = (v) => Number(v) || 0;
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const when = (iso) => (iso ? String(iso).replace("T", " ").slice(5, 16) : "");

/** Cuántos problemas trae un resumen (para ordenar y para decir «sin problemas»). */
export function problemCount({ activity: a, conversations: c, flows: f } = {}) {
  return n(a?.turns?.failed) + n(a?.turns?.needsReview) + n(a?.tools?.failed)
    + n(c?.router?.fallbacks) + n(c?.voice?.misheard) + n(c?.voice?.silence) + n(c?.voice?.guardDrops) + n(c?.voice?.flowFailures)
    + n(f?.totals?.failedNodes) + n(f?.totals?.misunderstood);
}

/**
 * Líneas de texto de un resumen. Solo salen las secciones con datos.
 * `nameOf(code)` traduce el código de un agente a su nombre (tabla por agente, sin `serviceCode`).
 */
export function formatAgentErrors({ activity: a, conversations: c, flows: f, missing = [] } = {}, { width = 160, top = 5, nameOf = (x) => x, byAgent = false } = {}) {
  const lines = [];
  if (a) {
    const t = a.turns || {};
    const types = (t.byType || []).filter((x) => n(x.count)).map((x) => `${x.type} ${x.count}`).join(", ");
    lines.push(`Turnos: ${n(t.total)} · fallidos ${n(t.failed)}${types ? ` (${types})` : ""} · pidieron revisión humana ${n(t.needsReview)}`);
    for (const x of (t.byCode || []).slice(0, top)) lines.push(`    ${x.type} · ${x.code}: ${x.count}`);
    const tl = a.tools || {};
    lines.push(`Herramientas: ${n(tl.total)} llamadas · fallidas ${n(tl.failed)} (${n(tl.dataActionFailed)} en acciones de datos)`);
    const failing = (tl.byTool || []).filter((x) => n(x.failed)).sort((x, y) => n(y.failed) - n(x.failed));
    for (const x of failing.slice(0, top)) {
      const kind = x.kind === "data_action" ? "acción de datos" : "herramienta";
      lines.push(`  ✗ ${x.tool} (${kind}) ${n(x.failed)}/${n(x.total)}${x.lastAt ? `  último ${when(x.lastAt)}` : ""}`);
      if (x.lastError) lines.push(`      ${clip(String(x.lastError), width)}`);
    }
    if (failing.length > top) lines.push(`    … y ${failing.length - top} más (--json para verlas todas)`);
    if (a.truncated) lines.push("    (el detalle llegó al tope de filas: acota --since para un desglose completo)");
    const tech = a.technical || {};
    if (n(tech.total)) {
      lines.push(`Fallas de la plataforma: ${n(tech.total)}`);
      for (const x of (tech.topMessages || []).slice(0, top)) lines.push(`    ${x.service} [${x.severity}] ×${x.count}: ${clip(String(x.message ?? ""), width)}`);
    }
  }
  if (c) {
    const r = c.router || {};
    if (n(r.routed) || n(r.fallbacks)) lines.push(`Ruteo: ${n(r.routed)} turnos · sin ruta ${n(r.fallbacks)}`);
    if (byAgent) {
      for (const x of (r.byAgent || []).filter((y) => n(y.fallbacks)).sort((y, z) => n(z.fallbacks) - n(y.fallbacks)).slice(0, top)) {
        lines.push(`    ${clip(String(nameOf(x.service) ?? x.service), 40).padEnd(40)} sin ruta ${n(x.fallbacks)}/${n(x.routed)} (${n(x.conversations)} conversaciones)`);
      }
    }
    const v = c.voice || {};
    if (n(v.replies)) {
      lines.push(`Voz: ${n(v.replies)} respuestas · no entendió ${n(v.misheard)} · silencio ${n(v.silence)} · texto interno quitado ${n(v.guardDrops)}${n(v.flowFailures) ? ` · pasos de flujo fallidos ${n(v.flowFailures)}` : ""}`);
    }
  }
  if (f && (n(f.executions?.total) || n(f.totals?.failedNodes) || n(f.totals?.misunderstood))) {
    lines.push(`Flujos guiados: ${n(f.executions?.total)} ejecuciones · fallidas ${n(f.executions?.failed)} · nodos con fallo ${n(f.totals?.failedNodes)} (${n(f.totals?.dataActionFailures)} acciones de datos) · entradas no entendidas ${n(f.totals?.misunderstood)}`);
    for (const x of [...(f.dataActions || []), ...(f.otherNodes || [])].sort((x, y) => n(y.failed) - n(x.failed)).slice(0, top)) {
      lines.push(`  ✗ ${x.flowName || x.flow} › ${x.nodeName || x.node} (${x.nodeType}) ${n(x.failed)}/${n(x.total)}${x.lastAt ? `  último ${when(x.lastAt)}` : ""}`);
      const why = [x.lastCode, x.lastMessage].filter(Boolean).join(" · ");
      if (why) lines.push(`      ${clip(why, width)}`);
    }
    for (const x of (f.understanding || []).slice(0, top)) {
      lines.push(`  ? ${x.flowName || x.flow} › ${x.nodeName || x.node} salió por ${x.port}: ${n(x.total)} (${n(x.conversations)} conversaciones)`);
    }
  }
  if (byAgent && a?.agents?.length) {
    const rows = a.agents
      .map((x) => ({ ...x, problems: n(x.failedTurns) + n(x.needsReview) + n(x.toolFailures) }))
      .filter((x) => x.problems)
      .sort((x, y) => y.problems - x.problems);
    if (rows.length) lines.push("Agentes con más problemas:");
    for (const x of rows.slice(0, Math.max(top, 10))) {
      lines.push(`    ${clip(String(nameOf(x.service) ?? x.service ?? "(sin agente)"), 40).padEnd(40)} turnos fallidos ${n(x.failedTurns)}/${n(x.turns)} · herramientas ${n(x.toolFailures)}/${n(x.toolCalls)} (${n(x.dataActionFailures)} acciones de datos)`);
    }
  }
  const labels = { activity: "turnos y herramientas", conversations: "voz y ruteo", flows: "flujos guiados" };
  for (const m of missing) lines.push(`⚠ Sin datos de ${labels[m.section] ?? m.section}: ${m.error}`);
  return lines;
}
