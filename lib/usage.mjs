// Consumo de tokens de un turno. El disparador lo devuelve en `data.usage`
// ({ prompt_tokens, completion_tokens, total_tokens, model }); agents-ai lo llama `llm_usage`, así
// que se aceptan los dos. En un agente con lienzo es la suma del router y de los trabajadores.

const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);

/** `data` del disparador → { prompt, completion, total, model } o null si no trae consumo. */
export function parseUsage(data) {
  const u = data?.usage ?? data?.llm_usage ?? null;
  if (!u || typeof u !== "object") return null;
  const prompt = int(u.prompt_tokens ?? u.input_tokens);
  const completion = int(u.completion_tokens ?? u.output_tokens);
  const total = int(u.total_tokens) || prompt + completion;
  if (!total) return null;
  return { prompt, completion, total, model: u.model ? String(u.model) : null };
}

/** Acumulador: `add(usage)` por turno (null = turno sin dato) y `summary()` al final. */
export function usageTotals() {
  const acc = { turns: 0, missing: 0, prompt: 0, completion: 0, total: 0, models: new Set() };
  return {
    add(u) {
      acc.turns++;
      if (!u) { acc.missing++; return; }
      acc.prompt += u.prompt;
      acc.completion += u.completion;
      acc.total += u.total;
      if (u.model) acc.models.add(u.model);
    },
    get turns() { return acc.turns; },
    summary: () => ({ ...acc, models: [...acc.models] }),
  };
}

/** 8030 → «8.030». */
export const fmt = (n) => String(int(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");

/** Una línea por turno: «8.030 (8.024 entrada · 6 salida) · gpt-6-luna». */
export function formatUsage(u) {
  if (!u) return "sin dato (el disparador no lo devolvió)";
  return `${fmt(u.total)} (${fmt(u.prompt)} entrada · ${fmt(u.completion)} salida)${u.model ? ` · ${u.model}` : ""}`;
}

/** Total de una sesión o de una suite: «24.090 en 3 turnos (promedio 8.030) …». */
export function formatUsageTotal(s) {
  const counted = s.turns - s.missing;
  if (!counted) return `sin dato en ${s.turns} turno(s)`;
  const avg = Math.round(s.total / counted);
  return `${fmt(s.total)} en ${counted} turno(s) (${fmt(s.prompt)} entrada · ${fmt(s.completion)} salida · promedio ${fmt(avg)} por turno)`
    + (s.models.length ? ` · ${s.models.join(", ")}` : "")
    + (s.missing ? ` · ${s.missing} turno(s) sin dato` : "");
}
