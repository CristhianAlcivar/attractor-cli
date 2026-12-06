// Registros de herramientas: GET /api/tool-logs?serviceId=&startDate=&limit= (logging-service).
// Exige el módulo TOOL LOGS en el rol de la aplicación API.
//
// Ojo: las herramientas que usa un subflow del lienzo se registran con el serviceId del agente
// RAÍZ, no con el del especialista. Para ver lo que hizo un especialista dentro de un lienzo hay
// que consultar el raíz.

/** Fila de la API → { at, tool, action, args, result, error, durationMs, conversationId }. */
export function parseToolLog(r) {
  let m = r?.act_metadata;
  if (typeof m === "string") { try { m = JSON.parse(m); } catch { m = { raw: m }; } }
  m = m && typeof m === "object" ? m : {};
  const num = (...vs) => { for (const v of vs) if (v != null && v !== "" && Number.isFinite(Number(v))) return Number(v); return null; };
  const error = m.error ?? m.err ?? (m.success === false ? m.message ?? "falló" : null);
  return {
    at: r?.act_date ?? r?.created_at ?? null,
    tool: r?.act_resource_id ?? r?.tool ?? r?.tool_name ?? m.tool ?? null,
    action: r?.act_action ?? null,
    args: m.args ?? m.arguments ?? m.input ?? null,
    result: m.result ?? m.output ?? null,
    error: error == null ? null : typeof error === "string" ? error : JSON.stringify(error),
    durationMs: num(m.duration_ms, m.durationMs, m.elapsed_ms, m.latency_ms, m.duration, r?.act_duration, r?.duration_ms),
    conversationId: m.conversation_id ?? m.conversationId ?? r?.conversation_id ?? null,
  };
}

/**
 * Registros desde `since` (ISO), del más antiguo al más reciente.
 * @returns {Promise<Array>} filas ya parseadas
 */
export async function fetchToolLogs(api, { serviceCode, since, limit = 100 }) {
  let data;
  try {
    data = await api("GET", `/tool-logs?serviceId=${encodeURIComponent(serviceCode)}&startDate=${encodeURIComponent(since)}&limit=${limit}`);
  } catch (err) {
    if (err.status === 403) {
      const e = new Error("La aplicación API no tiene permiso para leer los registros de herramientas: agrega TOOL LOGS (leer) a su rol.");
      e.status = 403;
      throw e;
    }
    throw err;
  }
  const rows = data?.rows || data?.items || data?.logs || (Array.isArray(data) ? data : []);
  return rows.map(parseToolLog).sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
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
export function formatToolLog(row, { width = 160 } = {}) {
  const time = row.at ? String(row.at).replace("T", " ").slice(5, 19) : "—";
  const dur = row.durationMs != null ? `${Math.round(row.durationMs)} ms` : "";
  const args = row.args == null ? "" : clip(JSON.stringify(row.args), Math.max(40, width - 60));
  const head = `${row.error ? "✗" : "✓"} ${time}  ${String(row.tool ?? "?").padEnd(22)} ${dur.padStart(8)}  ${args}`;
  return row.error ? `${head}\n    error: ${clip(row.error, width)}` : head;
}
