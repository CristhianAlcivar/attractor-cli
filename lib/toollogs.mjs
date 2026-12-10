// Registros de herramientas: GET /api/tool-logs (logging-service → /activity/tool-logs).
// Query: serviceId, tool, status=ok|error|all, startDate, endDate, limit (≤ 500), offset.
// Respuesta { rows, total }, de la más reciente a la más antigua. Cada fila: act_date,
// act_action (tool_executed | tool_failed), act_resource_id (herramienta) y act_metadata (JSON
// en texto: duration_ms, args ya enmascarados, result, error, channel, ok; tool_kind = "data_action"
// si es una acción de datos). No trae conversación.
// Exige el módulo TOOL LOGS en el rol de la aplicación API.
//
// Solo registra el mcp-server: recall_customer/remember_customer (memoria), consultar_agente y
// ejecutar_codigo no aparecen. Las herramientas de un subflow del lienzo aparecen con el agente
// RAÍZ en producción (lo que se observa), aunque el código de agents-ai las llama con el
// especialista: para no perder ninguna, consulta los dos.

/** Fila de la API → { at, tool, action, args, result, error, durationMs, conversationId }. */
export function parseToolLog(r) {
  let m = r?.act_metadata;
  if (typeof m === "string") { try { m = JSON.parse(m); } catch { m = { raw: m }; } }
  m = m && typeof m === "object" ? m : {};
  const num = (...vs) => { for (const v of vs) if (v != null && v !== "" && Number.isFinite(Number(v))) return Number(v); return null; };
  const failed = r?.act_action === "tool_failed" || m.ok === false || m.success === false;
  const error = m.error ?? m.err ?? (failed ? m.message ?? "falló" : null);
  return {
    id: r?.act_code ?? null,
    at: r?.act_date ?? r?.created_at ?? null,
    tool: r?.act_resource_id ?? r?.tool ?? r?.tool_name ?? m.tool ?? null,
    action: r?.act_action ?? null,
    kind: m.tool_kind ?? null,
    args: m.args ?? m.arguments ?? m.input ?? null,
    result: m.result ?? m.output ?? null,
    error: error == null ? null : typeof error === "string" ? error : JSON.stringify(error),
    durationMs: num(m.duration_ms, m.durationMs, m.elapsed_ms, m.latency_ms, m.duration, r?.act_duration, r?.duration_ms),
    conversationId: m.conversation_id ?? m.conversationId ?? r?.conversation_id ?? null,
  };
}

/**
 * Registros desde `since` (ISO) de uno o varios agentes, del más antiguo al más reciente.
 * `limit` es el total por agente (se pagina de a 500). `tool` y `errorsOnly` filtran en el servidor.
 * @returns {Promise<Array>} filas ya parseadas, con `serviceCode`
 */
export async function fetchToolLogs(api, { serviceCode, serviceCodes, since, until, limit = 100, tool, errorsOnly = false }) {
  const codes = [...new Set(serviceCodes?.length ? serviceCodes : [serviceCode])];
  const all = [];
  for (const code of codes) {
    for (let offset = 0; offset < limit;) {
      const page = Math.min(500, limit - offset);
      const q = new URLSearchParams({ serviceId: code, startDate: since, limit: String(page), offset: String(offset) });
      if (until) q.set("endDate", until);
      if (tool) q.set("tool", tool);
      if (errorsOnly) q.set("status", "error");
      let data;
      try {
        data = await api("GET", `/tool-logs?${q}`);
      } catch (err) {
        if (err.status === 403) {
          const e = new Error("La aplicación API no tiene permiso para leer los registros de herramientas: agrega TOOL LOGS (leer) a su rol.");
          e.status = 403;
          throw e;
        }
        throw err;
      }
      const rows = data?.rows || data?.items || data?.logs || (Array.isArray(data) ? data : []);
      all.push(...rows.map((r) => ({ ...parseToolLog(r), serviceCode: r.act_service ?? code })));
      offset += rows.length;
      if (rows.length < page) break;
    }
  }
  const seen = new Set();
  return all
    .filter((r) => { if (!r.id) return true; if (seen.has(r.id)) return false; seen.add(r.id); return true; })
    .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
}

/** "30m", "2h", "1d", "45s" o una fecha ISO → ISO. */
export function parseSince(value, now = Date.now()) {
  if (value == null || value === true || value === "") return new Date(now - 60 * 60 * 1000).toISOString();
  const m = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|min|h|d)$/i);
  if (m) {
    const mult = { s: 1e3, m: 6e4, min: 6e4, h: 36e5, d: 864e5 }[m[2].toLowerCase()];
    return new Date(now - Number(m[1]) * mult).toISOString();
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`--since: «${value}» no es una duración (30m, 2h, 1d) ni una fecha ISO`);
  return d.toISOString();
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Una línea por registro, para la terminal. */
export function formatToolLog(row, { width = 160, agent = null } = {}) {
  const time = row.at ? String(row.at).replace("T", " ").slice(5, 19) : "—";
  const dur = row.durationMs != null ? `${Math.round(row.durationMs)} ms` : "";
  const args = row.args == null ? "" : clip(JSON.stringify(row.args), Math.max(40, width - 60));
  const who = agent ? `[${clip(String(agent), 24)}] ` : "";
  const head = `${row.error ? "✗" : "✓"} ${time}  ${who}${String(row.tool ?? "?").padEnd(22)} ${dur.padStart(8)}  ${args}`;
  return row.error ? `${head}\n    error: ${clip(row.error, width)}` : head;
}
