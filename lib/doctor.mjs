// attractor doctor <spec.json>: revisa, sin cambiar nada, que todo lo que la spec necesita esté
// en su lugar: token, workspace, agente, disparador HTTP, acciones de datos, tablas,
// integraciones y versión publicada frente al borrador. Nunca imprime secretos: de una key o
// un token solo se dice si existe y cuántos caracteres tiene.

import { findServiceByName, readAgent, resolveWorkspace, withListedFields } from "./api.mjs";
import { describeKey, MAPS_KEY_RE } from "./integrations.mjs";
import { listTables } from "./tables.mjs";
import { agentTools, flowOf, orchestrates, sameFlow, validateFlow } from "./flow.mjs";
import { describeSkillPlan, normalizeSkills, planSkills, readAgentSkills, readCatalog, skillWarnings } from "./skills.mjs";
import { describeCustomerMemory, diffMemory, memoryPolicyFromSpec } from "./memory.mjs";
import { fetchToolLogs } from "./toollogs.mjs";

const TIMEOUT_RE = /timed?\s*-?\s*out|timeout|ETIMEDOUT|aborted/i;

/**
 * ¿Responde la URL dentro del timeout de la acción? Se prueba con HEAD (no ejecuta la acción; un
 * 404/405 también cuenta como «responde»). Con {placeholders} en la ruta se prueba el origen.
 * OJO: mide desde esta máquina, no desde la plataforma; un host puede responder aquí y no allá.
 */
export async function probeUrl(url, { timeoutMs = 10000, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  let target = url;
  try {
    const u = new URL(url);
    if (/[{}]|%7B|%7D/i.test(u.pathname + u.search)) target = u.origin + "/";
  } catch {
    return { ok: false, detail: "URL inválida" };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = now();
  try {
    const res = await fetchImpl(target, { method: "HEAD", signal: ctrl.signal, redirect: "manual" });
    const ms = now() - t0;
    return { ok: true, ms, status: res.status, slow: ms > timeoutMs * 0.6 };
  } catch (err) {
    const ms = now() - t0;
    const timedOut = ctrl.signal.aborted || TIMEOUT_RE.test(String(err?.message));
    return { ok: false, ms, detail: timedOut ? `sin respuesta en ${Math.round(timeoutMs / 1000)} s` : (err?.cause?.code || err?.message || "error de red") };
  } finally {
    clearTimeout(timer);
  }
}

const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();

/**
 * @returns {Promise<Array<{ status: "ok"|"warn"|"fail", area: string, detail: string }>>}
 */
export async function runDoctor({ spec, client, wantedWorkspace = "", env = process.env, fetchImpl = globalThis.fetch, flow = null, probe = probeUrl, now = () => Date.now() }) {
  const checks = [];
  const add = (status, area, detail) => checks.push({ status, area, detail });
  const api = client.api;

  // 1. Token
  try {
    await client.getToken();
    const mins = client.state.expiresIn ? `, válido por ${Math.round(client.state.expiresIn / 60)} min` : "";
    add("ok", "Token", `aplicación API conectada${mins}`);
  } catch (err) {
    add("fail", "Token", `${err.message}. Revisa el client ID y el secret (attractor login).`);
    return checks;
  }

  // 2. Workspace
  try {
    const ws = await resolveWorkspace(client, wantedWorkspace);
    add("ok", "Workspace", `${ws.name}${ws.is_default ? " (por defecto)" : ""}`);
  } catch (err) {
    add("fail", "Workspace", err.status === 403 ? "sin permiso WORKSPACES (leer) en el rol de la aplicación API" : err.message);
    return checks;
  }

  // 2b. Permiso sobre las tablas de datos. Se revisa siempre: sin él, apply falla al crear o
  // cambiar tablas y flow check no puede saber si un especialista recibe query_data_table o
  // upsert_data_table_row (dependen del acceso de cada tabla).
  let tables = null;
  let tablesError = null;
  try {
    tables = await listTables(api, client.state.workspace);
  } catch (err) {
    tablesError = err;
  }
  const specTables = spec.data_tables || [];
  const usesTables = specTables.length > 0 || (flow?.nodes || []).some((n) =>
    (n?.subflow?.allowedTools || []).some((t) => t === "query_data_table" || t === "upsert_data_table_row"));
  if (tablesError?.status === 403) {
    // Crear una tabla desde CSV o cambiar su acceso necesita el permiso; enlazar por code, no.
    const toCreate = specTables.filter((t) => !t.code).map((t) => t.name);
    const toAccess = specTables.filter((t) => t.code && t.agent_access !== undefined).map((t) => t.code);
    const toReset = (spec.testing?.reset_tables || []).map((t) => t.name || t.code);
    add(toCreate.length || toAccess.length || toReset.length ? "fail" : "warn", "Permiso DATA TABLES",
      "la aplicación API no puede leer las tablas de datos (403). "
      + (toReset.length ? `Las pruebas no podrán restaurar ${toReset.join(", ")} (testing.reset_tables): lo que escribió una corrida lo verá la siguiente. ` : "")
      + (toCreate.length ? `apply fallará al crear ${toCreate.join(", ")}. ` : "")
      + (toAccess.length ? `apply no podrá cambiar el acceso (agent_access) de ${toAccess.join(", ")}: solo la enlaza y avisa. ` : "")
      + (usesTables ? "No se puede comprobar si el agente y sus especialistas reciben query_data_table y upsert_data_table_row (dependen del acceso de cada tabla). " : "")
      + "Agrega el módulo DATA TABLES (leer, crear y editar) al rol de la aplicación API.");
  } else if (tablesError) {
    add("warn", "Permiso DATA TABLES", `no se pudo leer las tablas: ${tablesError.message}`);
  } else if (usesTables) {
    add("ok", "Permiso DATA TABLES", `lectura de tablas: sí (${tables.length} en el workspace; crear y editar no se pueden comprobar sin escribir)`);
  }

  // 3. Agente
  let agent = null;
  try {
    const found = await findServiceByName(api, spec.name);
    if (!found) {
      add("fail", "Agente", `no existe "${spec.name}" en este workspace (attractor apply lo crea)`);
    } else {
      agent = await readAgent(api, found.code);
      agent.service = withListedFields(agent.service, found);
      add("ok", "Agente", `"${spec.name}" (${found.code})${agent.prompt ? "" : " — sin prompt en la configuración"}`);
      if (!agent.prompt) add("fail", "Prompt", "la configuración del agente no tiene prompt");
    }
  } catch (err) {
    add("fail", "Agente", err.message);
  }

  // 3b. Permisos de lectura que no bloquean apply pero sí lo que se ve al probar.
  const denied = async (path) => {
    try { await api("GET", path); return false; } catch (err) { return err.status === 403; }
  };
  const flowSpec = Boolean(spec.flow) || Boolean(flow?.nodes?.length) || orchestrates(flowOf(agent?.prompt));
  const checksTools = (spec.tests || []).some((t) => t?.expect?.called_tool !== undefined || t?.expect?.not_called_tool !== undefined);
  if (await denied("/tool-logs?limit=1")) {
    add("warn", "Permiso TOOL LOGS",
      "la aplicación API no puede leer los registros de herramientas (403). Sin él "
      + (checksTools ? "los casos con called_tool/not_called_tool quedan «no verificables», " : "")
      + "no funcionan attractor logs ni chat --tools"
      + (flowSpec ? ", y las pruebas no muestran qué herramientas usó cada especialista del lienzo" : "")
      + ". Agrega TOOL LOGS (leer) al rol de la aplicación API.");
  } else {
    add("ok", "Permiso TOOL LOGS", "lectura de registros de herramientas: sí");
  }
  if (await denied("/analytics/00000000-0000-0000-0000-000000000000/events")) {
    add("warn", "Permiso ANALYTICS",
      "la aplicación API no puede leer la traza de conversaciones (403). Sin él no funcionan attractor trace ni chat --trace"
      + (flowSpec ? ": cuando un trabajador del lienzo falla o elige mal, no se ve la ruta elegida ni el motivo técnico" : "")
      + ". Agrega ANALYTICS (leer) al rol de la aplicación API.");
  } else {
    add("ok", "Permiso ANALYTICS", "lectura de la traza de conversaciones: sí");
  }
  // Rango de un minuto: solo interesa el código de respuesta. Una plataforma sin el tablero
  // (404) no se informa.
  const errorsStatus = await api("GET", `/agent-errors/activity?startDate=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`)
    .then(() => 200, (err) => err.status ?? 0);
  if (errorsStatus === 403) {
    add("warn", "Permiso AGENT ERRORS",
      "la aplicación API no puede leer los errores del agente (403). Sin él no funciona attractor errors "
      + "(turnos fallidos, acciones de datos que fallan, ruteo sin ruta). Agrega AGENT ERRORS (leer) al rol de la aplicación API.");
  } else if (errorsStatus === 200) {
    add("ok", "Permiso AGENT ERRORS", "lectura de los errores del agente: sí");
  }

  if (agent) {
    // 4. Disparador HTTP
    const tr = agent.service.integrations?.http_trigger;
    const tokenLen = String(tr?.token || "").length;
    if (tr?.enabled && tokenLen >= 16) {
      add(tr.response_mode === "callback" ? "warn" : "ok", "Disparador HTTP",
        `encendido, token de ${tokenLen} car.${tr.response_mode === "callback" ? ", en modo callback (apply lo pasa a sync para probar)" : ""}`);
    } else {
      add("warn", "Disparador HTTP", `${tr?.enabled ? "encendido sin token válido" : "apagado"} (apply lo enciende para probar y lo apaga al terminar)`);
    }

    // 5. Publicado frente al borrador
    let pub = agent.service.publishedVersion;
    let pending = null;
    let publishedAt = null;
    try {
      const st = await api("GET", `/service/${agent.service.code}/publish-status`);
      pending = Boolean(st.has_unpublished_changes);
      publishedAt = st.published_at ?? null;
    } catch { /* endpoint no disponible: se informa solo la versión */ }
    const label = pub != null ? `versión ${pub}` : publishedAt ? "publicado" : null;
    const when = publishedAt ? ` (${String(publishedAt).slice(0, 16).replace("T", " ")} UTC)` : "";
    if (!label) add("warn", "Publicación", "nunca se publicó: el disparador y los canales no responden con este agente");
    else if (pending) add("warn", "Publicación", `${label}${when}; el borrador tiene cambios sin publicar (apply publica si la spec cambió algo)`);
    else add("ok", "Publicación", `${label}${when}${pending === false ? ", sin cambios pendientes" : ""}`);
  }

  // 6. Acciones de datos
  if (spec.tools?.length) {
    const linked = (agent?.prompt?.dataactions || []).map((d) => (typeof d === "string" ? { code: d } : d));
    for (const t of spec.tools) {
      let exists = null;
      try {
        const data = await api("GET", `/data-action?page=1&limit=50&search=${encodeURIComponent(t.name)}`);
        exists = (data.dataactions || data.items || []).find((d) => d.name === t.name) || null;
      } catch (err) {
        add("fail", "Acción de datos", `${t.name}: no se pudo consultar (${err.status === 403 ? "sin permiso DATA ACTION" : err.message})`);
        continue;
      }
      if (!exists) { add("fail", "Acción de datos", `${t.name}: no existe (attractor apply la crea)`); continue; }
      if (!agent) { add("ok", "Acción de datos", `${t.name}: existe`); continue; }
      const isLinked = linked.some((d) => d.code === exists.code || d.name === t.name);
      add(isLinked ? "ok" : "fail", "Acción de datos", `${t.name}: ${isLinked ? "existe y está enlazada" : "existe pero NO está enlazada al agente (el agente no puede usarla)"}`);
    }
    const extra = linked.filter((d) => d.name && !spec.tools.some((t) => t.name === d.name));
    if (extra.length) add("warn", "Acción de datos", `enlazadas que la spec no declara (apply las quita): ${extra.map((d) => d.name).join(", ")}`);
  }

  // 6b. ¿Las URLs de las acciones responden a tiempo? Desde aquí (HEAD) y según lo que la
  // plataforma registró en los últimos 7 días (los timeouts que vio el agente).
  if (spec.tools?.length) {
    let logs = null;
    if (agent) {
      try {
        logs = await fetchToolLogs(api, { serviceCode: agent.service.code, since: new Date(now() - 7 * 864e5).toISOString(), limit: 500 });
      } catch { /* sin TOOL LOGS: solo la prueba local */ }
    }
    for (const t of spec.tools) {
      if (!t.url) continue;
      const timeoutS = t.timeout ?? 10;
      const r = await probe(t.url, { timeoutMs: timeoutS * 1000, fetchImpl });
      const mine = (logs || []).filter((l) => l.tool === t.name);
      const timeouts = mine.filter((l) => l.error && TIMEOUT_RE.test(l.error));
      const durs = mine.map((l) => l.durationMs).filter((d) => d != null);
      const avg = durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : null;
      const platform = logs == null ? "" : mine.length
        ? `; en la plataforma (7 días): ${mine.length} llamada(s)${avg != null ? `, ${avg} ms de media` : ""}${timeouts.length ? `, ${timeouts.length} con timeout` : ""}`
        : "; sin llamadas registradas en 7 días";
      const local = r.ok ? `responde desde aquí en ${r.ms} ms (HTTP ${r.status}, timeout ${timeoutS} s)` : `no responde desde aquí: ${r.detail}`;
      const status = timeouts.length || !r.ok ? "fail" : r.slow ? "warn" : "ok";
      const hint = timeouts.length && r.ok
        ? ". Responde aquí pero la plataforma da timeout: el host no es alcanzable desde la plataforma (o tarda más); usa otro host o sube timeout"
        : "";
      add(status, "URL de acción", `${t.name}: ${local}${platform}${hint}`);
    }
  }

  // 6c. Lienzo: forma, especialistas y allowedTools de cada subflow.
  const savedFlow = agent ? flowOf(agent.prompt) : null;
  const checkFlow = flow || savedFlow;
  if (checkFlow) {
    const origin = flow ? "de la spec" : "del agente";
    if (agent && savedFlow && agent.prompt.answers?.flow_data && !sameFlow(agent.prompt.answers.flowData, agent.prompt.answers.flow_data)) {
      add("warn", "Lienzo", "flowData y flow_data del agente son distintos (attractor flow apply los iguala)");
    }
    if (flow && agent) {
      add(sameFlow(savedFlow, flow) ? "ok" : "warn", "Lienzo",
        sameFlow(savedFlow, flow) ? "el agente tiene el mismo lienzo que la spec" : "el lienzo del agente es distinto al de la spec (apply lo reemplaza)");
    }
    if (!orchestrates(checkFlow)) add("warn", "Lienzo", "no tiene nodos router ni subflow: la plataforma no orquesta con él");
    try {
      const v = await validateFlow(api, checkFlow, { rootCode: agent?.service.code, workspace: client.state.workspace });
      for (const e of v.errors) add("fail", "Lienzo", e);
      for (const w of v.warnings) add("warn", "Lienzo", w);
      for (const sf of v.subflows.filter((x) => !x.missing.length)) {
        add("ok", "Lienzo", `subflow «${sf.label}» → ${sf.agent}: ${sf.allowed.length ? sf.allowed.join(", ") : "sin allowedTools"}`);
      }
      if (!v.errors.length) add("ok", "Lienzo", `${origin}: ${checkFlow.nodes.length} nodos, ${(checkFlow.edges || []).length} aristas, sin errores`);
    } catch (err) {
      add("fail", "Lienzo", `no se pudo revisar: ${err.message}`);
    }
  }

  // 6d. Memoria (perfil del agente; en vivo, sin publicar)
  if (agent) {
    try {
      const view = await api("GET", `/service/${agent.service.code}/profile`);
      const current = view?.profile?.memoryPolicy || {};
      const wanted = memoryPolicyFromSpec(spec.memory);
      const diffs = wanted ? diffMemory(current, wanted) : [];
      const conv = current.conversation?.window != null ? `; conversación: ${current.conversation.enabled === false ? "apagada" : `${current.conversation.window} mensajes`}` : "";
      add(diffs.length ? "warn" : "ok", "Memoria",
        `${describeCustomerMemory(current.customer)}${conv}${diffs.length ? `; distinto de la spec (apply lo cambia): ${diffs.join("; ")}` : ""}`);
    } catch (err) {
      add("warn", "Memoria", `no se pudo leer el perfil (${err.status === 403 ? "sin permiso SERVICE" : err.message})`);
    }
  }

  // 6e. Skills: que existan en el catálogo, qué cambiaría apply y si les falta una herramienta o
  // un permiso (la misma regla que el panel). Sin `skills` en la spec se revisan los del agente.
  const wantedSkills = Array.isArray(spec.skills) ? normalizeSkills(spec.skills) : null;
  if (wantedSkills || agent) {
    try {
      const catalog = await readCatalog(api);
      const current = agent ? await readAgentSkills(api, agent.service.code) : [];
      const byCode = new Map(catalog.map((s) => [s.code, s]));
      if (wantedSkills) {
        const p = planSkills(current, wantedSkills, catalog);
        for (const e of p.errors) add("fail", "Skills", e);
        if (!p.errors.length) {
          if (!agent) add("ok", "Skills", `${wantedSkills.length ? wantedSkills.map((x) => x.skill).join(", ") : "ninguno"}: existen en el catálogo (apply los asigna al crear el agente)`);
          else if (p.changes) add("warn", "Skills", `distinto de la spec (apply lo cambia): ${describeSkillPlan(p)}`);
          else add("ok", "Skills", wantedSkills.length ? `${wantedSkills.map((x) => x.skill).join(", ")}: asignados como en la spec` : "ninguno, como en la spec");
        }
      } else if (current.length) {
        add("ok", "Skills", `el agente tiene ${current.map((l) => l.skill?.code).join(", ")} (la spec no declara skills: apply no los toca)`);
      }
      // Avisos sobre lo que quedaría activo: lo de la spec si lo declara; si no, lo del agente.
      const active = (wantedSkills
        ? wantedSkills.filter((w) => w.enabled !== false).map((w) => w.skill)
        : current.filter((l) => l.enabled).map((l) => l.skill?.code))
        .map((c) => byCode.get(c)).filter(Boolean);
      if (agent && active.length) {
        const [{ tools }, meta, profile] = await Promise.all([
          agentTools(api, agent.service.code),
          api("GET", "/service/skills/meta").catch(() => ({})),
          api("GET", `/service/${agent.service.code}/profile`).catch(() => ({})),
        ]);
        for (const w of skillWarnings(active, tools, profile?.profile?.permissions, meta?.toolCapabilities || [])) add("warn", "Skills", w);
      }
    } catch (err) {
      // Una plataforma sin skills (404) solo importa si la spec los pide.
      if (err.status !== 404 || wantedSkills) add("warn", "Skills", `no se pudieron revisar (${err.status === 403 ? "sin permiso SERVICE" : err.message})`);
    }
  }

  // 7. Tablas de datos
  if (spec.data_tables?.length) {
    // El permiso ya se informó arriba (2b); aquí solo lo que se puede ver con las tablas leídas.
    const linked = (agent?.prompt?.answers?.data_tables || []).map((x) => x?.code ?? x);
    for (const t of spec.data_tables) {
      const label = t.name || t.code;
      const found = tables?.find((x) => (t.code ? (x.dtb_code ?? x.code) === t.code : fold(x.dtb_name ?? x.name) === fold(t.name)));
      const code = t.code || found?.dtb_code || found?.code;
      if (tables && !found) {
        add("fail", "Tabla de datos", `${label}: no existe${t.code ? "" : " (attractor apply la crea desde el CSV)"}`);
        continue;
      }
      const rows = found?.dtb_row_count ?? found?.row_count;
      const searchable = (found?.dtb_columns || []).filter((c) => c.is_key).map((c) => c.key);
      const info = found ? ` (${rows ?? "?"} filas; busca por ${searchable.join(", ") || "ninguna columna"})` : "";
      if (!agent) { add(found ? "ok" : "warn", "Tabla de datos", `${label}${info}`); continue; }
      const have = found?.dtb_agent_access ?? found?.agent_access;
      if (found && t.agent_access !== undefined && have !== t.agent_access) {
        add("warn", "Tabla de datos", `${label}: acceso del agente ${have ?? "read"}, la spec pide ${t.agent_access} (apply lo cambia; vale para todos los agentes que usan la tabla)`);
      }
      const isLinked = code && linked.includes(code);
      add(isLinked ? "ok" : "fail", "Tabla de datos", `${label}${info}: ${isLinked ? "enlazada" : "NO está enlazada al agente"}`);
    }
  }

  // 8. Integraciones
  const intg = agent?.service.integrations || {};
  const wantMaps = spec.integrations?.google_maps;
  if (wantMaps || intg.google_maps) {
    const saved = intg.google_maps?.api_key;
    const parts = [`key en el agente: ${saved ? `sí (${String(saved).length} car.)` : "no"}`];
    let status = saved ? "ok" : wantMaps ? "fail" : "warn";
    if (wantMaps) {
      const local = String(env[wantMaps.api_key_env] ?? "").trim();
      if (!local) { parts.push(`${wantMaps.api_key_env}: no definida`); if (!saved) status = "fail"; }
      else if (!MAPS_KEY_RE.test(local)) { parts.push(`${wantMaps.api_key_env}: formato inválido (${local.length} car.)`); status = "fail"; }
      else {
        parts.push(`${wantMaps.api_key_env}: ${describeKey(local)}`);
        if (saved && saved !== local) { parts.push("distinta de la del agente (apply la reemplaza)"); status = "warn"; }
      }
      const g = intg.google_maps || {};
      if (wantMaps.region && g.region !== String(wantMaps.region).toLowerCase()) parts.push(`región ${g.region || "—"} → ${String(wantMaps.region).toLowerCase()}`);
    } else if (intg.google_maps?.region) {
      parts.push(`región ${intg.google_maps.region}`);
    }
    add(status, "Google Maps", parts.join("; "));
  }
  const wantScrape = spec.integrations?.scrape;
  if (wantScrape || intg.scrape) {
    const have = (intg.scrape?.allow_hosts || []).map((h) => String(h).toLowerCase());
    const want = (wantScrape?.allow_hosts || []).map((h) => String(h).toLowerCase());
    const missing = want.filter((h) => !have.includes(h));
    const extra = wantScrape ? have.filter((h) => !want.includes(h)) : [];
    const detail = `dominios en el agente: ${have.join(", ") || "ninguno"}` +
      (missing.length ? `; faltan: ${missing.join(", ")}` : "") +
      (extra.length ? `; sobran: ${extra.join(", ")}` : "");
    add(missing.length || (wantScrape && !have.length) ? "fail" : extra.length ? "warn" : "ok", "Web scraping", detail);
  }

  // 9. Piper, si la spec prueba por voz
  if (spec.testing?.voice?.enabled) {
    const url = (spec.testing.voice.piper_url || env.PIPER_URL || "http://localhost:8100").replace(/\/+$/, "");
    try {
      const res = await fetchImpl(`${url}/health`);
      add(res.ok ? "ok" : "warn", "Piper", `${url} → HTTP ${res.status}`);
    } catch (err) {
      add("warn", "Piper", `${url} no responde (${err.message}); las pruebas de voz fallarán`);
    }
  }

  return checks;
}

export function formatChecks(checks) {
  const icon = { ok: "✓", warn: "⚠", fail: "✗" };
  const w = Math.max(...checks.map((c) => c.area.length));
  const lines = checks.map((c) => `${icon[c.status]} ${c.area.padEnd(w)}  ${c.detail}`);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  lines.push("", fails ? `✗ ${fails} problema(s)${warns ? ` y ${warns} aviso(s)` : ""}` : warns ? `✓ Sin problemas (${warns} aviso(s))` : "✓ Todo en orden");
  return lines.join("\n");
}
