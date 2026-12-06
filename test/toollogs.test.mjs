import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../lib/api.mjs";
import { fetchToolLogs, formatToolLog, parseSince, parseToolLog } from "../lib/toollogs.mjs";
import { checkExpectations, createToolLogLookup, runSuite } from "../lib/testing.mjs";
import { mockFetch, noSleep } from "./mock-fetch.mjs";

test("parseToolLog lee act_metadata en texto, con args, error y duración", () => {
  const r = parseToolLog({
    act_date: "2026-12-06T20:30:01.000Z", act_action: "tool_error", act_resource_id: "bloquear_tarjeta",
    act_metadata: JSON.stringify({ args: { ultimos4: "4821" }, error: "mcp_call_error: timed out", duration_ms: 10012, conversation_id: "cv1" }),
  });
  assert.equal(r.tool, "bloquear_tarjeta");
  assert.deepEqual(r.args, { ultimos4: "4821" });
  assert.equal(r.error, "mcp_call_error: timed out");
  assert.equal(r.durationMs, 10012);
  assert.equal(r.conversationId, "cv1");
  assert.match(formatToolLog(r), /✗ 12-06 20:30:01  bloquear_tarjeta .*10012 ms.*\n    error: mcp_call_error: timed out/);
});

test("parseSince: duraciones relativas y fechas ISO", () => {
  const now = Date.parse("2026-12-06T12:00:00.000Z");
  assert.equal(parseSince("30m", now), "2026-12-06T11:30:00.000Z");
  assert.equal(parseSince("2h", now), "2026-12-06T10:00:00.000Z");
  assert.equal(parseSince("1d", now), "2026-12-05T12:00:00.000Z");
  assert.equal(parseSince("2026-12-01T08:00:00Z", now), "2026-12-01T08:00:00.000Z");
  assert.throws(() => parseSince("ayer", now), /no es una duración/);
});

test("fetchToolLogs: 403 explica el permiso; ordena del más antiguo al más reciente", async () => {
  const { fetch } = mockFetch({ "GET /api/tool-logs": () => ({ rows: [{ act_date: "b", act_resource_id: "y" }, { act_date: "a", act_resource_id: "x" }] }) });
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  assert.deepEqual((await fetchToolLogs(c.api, { serviceCode: "s1", since: "z" })).map((r) => r.tool), ["x", "y"]);

  const denied = mockFetch({ "GET /api/tool-logs": () => ({ status: 403, body: { success: false } }) });
  const d = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch: denied.fetch, sleep: noSleep });
  d.state.token = "t";
  await assert.rejects(fetchToolLogs(d.api, { serviceCode: "s1", since: "z" }), /TOOL LOGS/);
});

test("not_called_tool: falla si la usó, pasa si no, no verificable sin trazas", () => {
  const expect = { not_called_tool: "bloquear_tarjeta" };
  assert.match(checkExpectations("ok", expect, { toolCalls: ["query_data_table", "bloquear_tarjeta"] }).errors[0], /no debía usar la herramienta bloquear_tarjeta/);
  assert.deepEqual(checkExpectations("ok", expect, { toolCalls: ["query_data_table"] }).errors, []);
  assert.match(checkExpectations("ok", expect, { toolCalls: null }).warnings[0], /no verificable/);
});

test("not_called_tool consulta los registros y agota los intentos antes de dar por buena la ausencia", async () => {
  let n = 0;
  const { fetch } = mockFetch({ "GET /api/tool-logs": () => { n++; return { rows: n < 3 ? [] : [{ act_resource_id: "bloquear_tarjeta" }] }; } });
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  const lookup = createToolLogLookup(c.api, { serviceCode: "raiz", sleep: noSleep });
  const r = await runSuite({
    tests: [{ message: "me robaron la tarjeta", expect: { not_called_tool: "bloquear_tarjeta" } }],
    trigger: async () => ({ reply: "¿Confirma el bloqueo?", startedAt: "t", handoff: { type: "subflow", target: "emergencias" } }),
    lookupTools: lookup,
    newUserId: () => "u",
  });
  assert.equal(n, 3, "el registro llegó en el tercer intento");
  assert.equal(r.failed, 1);
});

test("show_tools: muestra las herramientas y el handoff de cada turno sin expectativa", async () => {
  const lines = [];
  await runSuite({
    tests: [{ message: "hola" }],
    trigger: async () => ({ reply: "hola", startedAt: "t", handoff: { type: "subflow", target: "emergencias" } }),
    lookupTools: async () => ["query_data_table"],
    newUserId: () => "u",
    showTools: true,
    log: (l) => lines.push(l),
  });
  assert.ok(lines.includes("    Herramientas: query_data_table"));
  assert.ok(lines.includes("    Handoff: subflow · emergencias"));
});
