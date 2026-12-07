// Traza de una conversación: GET /api/analytics/:conversationId/events (lo que muestra el panel
// en el detalle de la conversación). Exige el módulo ANALYTICS (leer) en el rol de la aplicación.
//
// Cada evento: { id, kind: router|worker|tool|transfer|validation|decision|handoff, name, status,
// startedAt, durationMs, metadata }. Cuando un trabajador del lienzo falla («Tuve un problema
// técnico…»), el veredicto del especialista llega como kind "validation", status "failed",
// con metadata.reason («… Motivo técnico: <code> · <mensaje>») y metadata.errorCode. El motivo
// técnico viaja siempre; los argumentos y salidas solo con trace_enabled.

/** Frases con que la plataforma responde cuando algo falló por dentro. */
export const TECHNICAL_FAILURE_RE = /problema t[eé]cnico|no alcancé a terminar tu solicitud/i;

export async function fetchTrace(api, conversationId) {
  try {
    const data = await api("GET", `/analytics/${conversationId}/events`);
    return data?.events || (Array.isArray(data) ? data : []);
  } catch (err) {
    if (err.status === 403) {
      const e = new Error("La aplicación API no tiene permiso para leer la traza de conversaciones: agrega ANALYTICS (leer) a su rol.");
      e.status = 403;
      throw e;
    }
    throw err;
  }
}

const FAILED = new Set(["failed", "error", "timeout", "rejected"]);

/** ¿El evento es un fallo? */
export const isFailure = (e) => FAILED.has(String(e?.status ?? "").toLowerCase()) || Boolean(e?.metadata?.errorCode || e?.metadata?.error);

/** Eventos desde `since` (ISO), o todos. */
export const eventsSince = (events, since) => (since ? events.filter((e) => String(e.startedAt ?? e.createdAt ?? "") >= since) : events);

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Una línea (o dos, con el motivo) por evento. */
export function formatTraceEvent(e, { width = 160 } = {}) {
  const m = e.metadata || {};
  const time = e.startedAt ? String(e.startedAt).replace("T", " ").slice(11, 19) : "—";
  const dur = e.durationMs != null ? `${Math.round(e.durationMs)} ms` : "";
  const mark = isFailure(e) ? "✗" : e.status === "skipped" ? "·" : "✓";
  const head = `${mark} ${time}  ${String(e.kind ?? "?").padEnd(10)} ${String(e.name ?? "").padEnd(24)} ${String(e.status ?? "").padEnd(9)} ${dur.padStart(8)}`;
  const why = m.reason ?? m.error ?? m.summary ?? null;
  const code = m.errorCode ? ` [${m.errorCode}]` : "";
  if (!why && !code) return head;
  return `${head}\n    ${clip(`${String(why ?? "")}${code}`.trim(), width)}`;
}
