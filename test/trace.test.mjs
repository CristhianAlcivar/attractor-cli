import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../lib/api.mjs";
import { TECHNICAL_FAILURE_RE, eventsSince, fetchTrace, formatTraceEvent, isFailure } from "../lib/trace.mjs";
import { mockFetch, noSleep } from "./mock-fetch.mjs";

function client(routes) {
  const { fetch, calls } = mockFetch(routes);
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  return { api: c.api, calls };
}

const FAIL = {
  id: "ev2", kind: "validation", name: "emergencias", status: "failed", startedAt: "2026-12-07T15:00:02.000Z", durationMs: 0,
  metadata: { operation: "worker_result", passed: false, errorCode: "tool_timeout",
    reason: "El especialista no completó la tarea. Motivo técnico: tool_timeout · bloquear_tarjeta no respondió" },
};

test("fetchTrace lee /analytics/:conv/events y explica el 403", async () => {
  const { api, calls } = client({ "GET /api/analytics/c1/events": () => ({ events: [FAIL] }) });
  assert.deepEqual(await fetchTrace(api, "c1"), [FAIL]);
  assert.ok(calls.some((c) => c.path === "/api/analytics/c1/events"));
  const denied = client({ "GET /api/analytics/c2/events": () => ({ status: 403, body: { success: false, error: "no" } }) });
  await assert.rejects(fetchTrace(denied.api, "c2"), /ANALYTICS \(leer\)/);
});

test("fallos, filtro por tiempo y formato con el motivo técnico", () => {
  const ok = { id: "ev1", kind: "router", name: "Clasificar", status: "ok", startedAt: "2026-12-07T15:00:00.000Z" };
  assert.equal(isFailure(FAIL), true);
  assert.equal(isFailure(ok), false);
  assert.deepEqual(eventsSince([ok, FAIL], "2026-12-07T15:00:01.000Z"), [FAIL]);
  const line = formatTraceEvent(FAIL);
  assert.match(line, /^✗ 15:00:02  validation emergencias/);
  assert.match(line, /Motivo técnico: tool_timeout .* \[tool_timeout\]/);
  assert.match(formatTraceEvent(ok), /^✓/);
  assert.ok(TECHNICAL_FAILURE_RE.test("Tuve un problema técnico procesando tu solicitud."));
});
