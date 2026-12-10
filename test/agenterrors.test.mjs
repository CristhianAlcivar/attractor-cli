import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../lib/api.mjs";
import { fetchAgentErrors, formatAgentErrors, problemCount } from "../lib/agenterrors.mjs";
import { mockFetch, noSleep } from "./mock-fetch.mjs";

function client(routes) {
  const { fetch, calls } = mockFetch(routes);
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  return { api: c.api, calls };
}

const ACTIVITY = {
  truncated: false,
  turns: { total: 40, failed: 3, needsReview: 1, byType: [{ type: "tool_error", count: 3 }], byCode: [{ type: "tool_error", code: "tool_timeout", count: 2 }] },
  tools: {
    total: 90, failed: 5, dataActionFailed: 4,
    byTool: [
      { tool: "search_knowledge", kind: "other", total: 50, failed: 1, lastError: "", lastAt: null },
      { tool: "consultar_saldo", kind: "data_action", total: 20, failed: 4, lastError: "timeout of 8000ms exceeded", lastAt: "2026-12-09T14:22:10.000Z" },
    ],
  },
  technical: { total: 0 },
  agents: [{ service: "a1", turns: 40, failedTurns: 3, needsReview: 1, toolCalls: 90, toolFailures: 5, dataActionFailures: 4 }],
};
const CONVERSATIONS = { voice: { replies: 0 }, router: { routed: 30, fallbacks: 2, byAgent: [] } };
const FLOWS = { executions: { total: 0, failed: 0 }, totals: { failedNodes: 0, dataActionFailures: 0, misunderstood: 0 }, dataActions: [], otherNodes: [], understanding: [] };

test("fetchAgentErrors pide las tres secciones con el rango y el agente", async () => {
  const { api, calls } = client({
    "GET /api/agent-errors/activity": () => ACTIVITY,
    "GET /api/agent-errors/conversations": () => CONVERSATIONS,
    "GET /api/agent-errors/flows": () => FLOWS,
  });
  const out = await fetchAgentErrors(api, { serviceCode: "a1", since: "2026-12-02T00:00:00.000Z", tz: "America/Guayaquil" });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].query, { startDate: "2026-12-02T00:00:00.000Z", serviceId: "a1", tz: "America/Guayaquil" });
  assert.equal(calls[1].query.tz, undefined); // conversations-service no usa tz
  assert.equal(out.missing.length, 0);
  assert.equal(problemCount(out), 3 + 1 + 5 + 2);
});

test("una sección caída no tapa las otras; 403 en las tres explica el permiso; 400 se muestra tal cual", async () => {
  const partial = client({
    "GET /api/agent-errors/activity": () => ACTIVITY,
    "GET /api/agent-errors/conversations": () => ({ status: 500, body: { success: false, error: "Internal server error" } }),
    "GET /api/agent-errors/flows": () => FLOWS,
  });
  const out = await fetchAgentErrors(partial.api, {});
  assert.equal(out.conversations, null);
  assert.deepEqual(out.missing.map((m) => m.section), ["conversations"]);
  assert.ok(formatAgentErrors(out).some((l) => l.startsWith("⚠ Sin datos de voz y ruteo")));

  // 200 con HTML (servicio sin la ruta): no se muestra como ceros.
  const html = client({
    "GET /api/agent-errors/activity": () => ({ status: 200, body: "<!DOCTYPE html><title>Access Denied</title>" }),
    "GET /api/agent-errors/conversations": () => CONVERSATIONS,
    "GET /api/agent-errors/flows": () => FLOWS,
  });
  const noActivity = await fetchAgentErrors(html.api, {});
  assert.equal(noActivity.activity, null);
  assert.ok(formatAgentErrors(noActivity).some((l) => /^⚠ Sin datos de turnos y herramientas: el servicio no devolvió un resumen/.test(l)));

  const denied = client({ "GET /api/agent-errors/:s": () => ({ status: 403, body: { success: false, error: "no" } }) });
  await assert.rejects(() => fetchAgentErrors(denied.api, {}), (e) => e.status === 403 && /AGENT ERRORS \(leer\)/.test(e.message));

  const bad = client({ "GET /api/agent-errors/:s": () => ({ status: 400, body: { success: false, error: "El rango máximo es de 92 días" } }) });
  await assert.rejects(() => fetchAgentErrors(bad.api, {}), /92 días/);
});

test("formatAgentErrors ordena por fallos, marca las acciones de datos y omite lo vacío", () => {
  const lines = formatAgentErrors({ activity: ACTIVITY, conversations: CONVERSATIONS, flows: FLOWS });
  assert.match(lines[0], /Turnos: 40 · fallidos 3 \(tool_error 3\) · pidieron revisión humana 1/);
  const tools = lines.filter((l) => l.startsWith("  ✗"));
  assert.match(tools[0], /consultar_saldo \(acción de datos\) 4\/20 {2}último 12-09 14:22/);
  assert.match(tools[1], /search_knowledge \(herramienta\) 1\/50/);
  assert.ok(lines.some((l) => l.includes("timeout of 8000ms exceeded")));
  assert.ok(lines.some((l) => l === "Ruteo: 30 turnos · sin ruta 2"));
  assert.ok(!lines.some((l) => /^Voz|^Flujos|plataforma/.test(l)));
  const org = formatAgentErrors({ activity: ACTIVITY }, { byAgent: true, nameOf: (c) => ({ a1: "Banco" })[c] });
  assert.ok(org.some((l) => /Banco\s+turnos fallidos 3\/40 · herramientas 5\/90 \(4 acciones de datos\)/.test(l)));
});
