// Un turno por el disparador HTTP (POST /api/agents/:code/trigger). No exige JWT: se autentica
// con X-Trigger-Token. Lo usan las pruebas de apply y `attractor chat`.

import { extractToolCalls } from "./testing.mjs";

/**
 * @returns {Promise<{ reply: string|null, error: string|null, status: string|null, handoff: any,
 *   toolCalls: string[]|null, conversationId: string|null, startedAt: string, data: object }>}
 */
export async function triggerTurn({ base, serviceCode, token, message, userId, test = true, fetchImpl = globalThis.fetch }) {
  const startedAt = new Date().toISOString();
  let res;
  let body = {};
  try {
    res = await fetchImpl(`${base}/api/agents/${serviceCode}/trigger`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Trigger-Token": token },
      // test: la conversación queda como prueba (no cuenta en producción ni en facturación).
      body: JSON.stringify({ message, user_id: userId, test }),
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    return { reply: null, error: err.message, status: null, handoff: null, toolCalls: null, conversationId: null, startedAt, data: {} };
  }
  const data = body.data || {};
  const common = {
    status: data.status ?? null,
    handoff: data.handoff ?? null,
    toolCalls: extractToolCalls(data),
    conversationId: data.conversation_id ?? null,
    startedAt,
    data,
  };
  // status "error": el disparador responde un texto genérico («Error interno.»); no es una
  // respuesta del agente y no debe pasar expectativas como not_contains.
  if (data.status === "error") {
    return { ...common, reply: null, error: `el agente falló (${data.error || data.reply?.text || "status error"})` };
  }
  const reply = data.reply?.text ?? null;
  const error = reply != null ? null
    : body.error?.message ?? body.error ?? (data.status === "human_in_charge" ? "un asesor tiene la conversación" : `HTTP ${res.status}`);
  return { ...common, reply, error };
}

/** Texto corto del handoff para mostrarlo en una línea. */
export function describeHandoff(h) {
  if (h == null || h === false) return null;
  if (typeof h !== "object") return String(h);
  const parts = [h.type ?? h.mode, h.target ?? h.queue ?? h.to ?? h.node ?? h.agent, h.reason].filter(Boolean);
  return parts.length ? parts.join(" · ") : JSON.stringify(h);
}
