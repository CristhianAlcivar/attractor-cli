import { test } from "node:test";
import assert from "node:assert/strict";
import { fmt, formatUsage, formatUsageTotal, parseUsage, usageTotals } from "../lib/usage.mjs";
import { runSuite } from "../lib/testing.mjs";
import { triggerTurn } from "../lib/trigger.mjs";
import { mockFetch } from "./mock-fetch.mjs";

const USAGE = { prompt_tokens: 8024, completion_tokens: 6, total_tokens: 8030, model: "gpt-6-luna" };

test("parseUsage lee usage (disparador) o llm_usage (agents-ai) y descarta lo vacío", () => {
  assert.deepEqual(parseUsage({ usage: USAGE }), { prompt: 8024, completion: 6, total: 8030, model: "gpt-6-luna" });
  assert.deepEqual(parseUsage({ llm_usage: { prompt_tokens: 10, completion_tokens: 5 } }), { prompt: 10, completion: 5, total: 15, model: null });
  assert.equal(parseUsage({}), null);
  assert.equal(parseUsage({ usage: { total_tokens: 0 } }), null);
  assert.equal(parseUsage(null), null);
});

test("formato por turno y total con promedio, modelos y turnos sin dato", () => {
  assert.equal(fmt(1234567), "1.234.567");
  assert.equal(formatUsage(parseUsage({ usage: USAGE })), "8.030 (8.024 entrada · 6 salida) · gpt-6-luna");
  assert.match(formatUsage(null), /sin dato/);
  const t = usageTotals();
  t.add(parseUsage({ usage: USAGE }));
  t.add(parseUsage({ usage: { prompt_tokens: 4703, completion_tokens: 47, total_tokens: 4750, model: "gpt-4o-mini" } }));
  t.add(null);
  assert.equal(formatUsageTotal(t.summary()),
    "12.780 en 2 turno(s) (12.727 entrada · 53 salida · promedio 6.390 por turno) · gpt-6-luna, gpt-4o-mini · 1 turno(s) sin dato");
  const empty = usageTotals();
  empty.add(null);
  assert.equal(formatUsageTotal(empty.summary()), "sin dato en 1 turno(s)");
});

test("triggerTurn devuelve usage, también cuando el agente falla", async () => {
  const { fetch } = mockFetch({
    // Con `status` en el objeto, el mock lo toma como respuesta: el cuerpo va explícito.
    "POST /api/agents/:code/trigger": () => ({ status: 200, body: { success: true, data: { reply: { text: "Hola." }, status: "answered", usage: USAGE } } }),
  });
  const ok = await triggerTurn({ base: "https://x.test", serviceCode: "a1", token: "t", message: "Hola", userId: "u", fetchImpl: fetch });
  assert.equal(ok.usage.total, 8030);
  const failed = mockFetch({
    "POST /api/agents/:code/trigger": () => ({ status: 502, body: { success: false, data: { status: "error", usage: USAGE } } }),
  });
  const bad = await triggerTurn({ base: "https://x.test", serviceCode: "a1", token: "t", message: "Hola", userId: "u", fetchImpl: failed.fetch });
  assert.equal(bad.reply, null);
  assert.equal(bad.usage.total, 8030);
});

test("runSuite con showUsage: tokens por turno, total y por corrida; sin showUsage no imprime nada", async () => {
  const out = [];
  let i = 0;
  const trigger = async () => ({ reply: "Hola", startedAt: "t", usage: ++i === 2 ? null : parseUsage({ usage: USAGE }) });
  const r = await runSuite({ tests: [{ message: "a" }, { message: "b" }], runs: 2, trigger, newUserId: () => "u", showUsage: true, log: (m) => out.push(m) });
  const text = out.join("\n");
  assert.equal((text.match(/ {4}Tokens: 8\.030/g) || []).length, 3);
  assert.match(text, / {4}Tokens: sin dato/);
  assert.match(text, /^Tokens: 24\.090 en 3 turno\(s\).*· 1 turno\(s\) sin dato$/m);
  assert.match(text, /corrida 1: 8\.030 en 1 turno\(s\).*1 turno\(s\) sin dato/);
  assert.match(text, /corrida 2: 16\.060 en 2 turno\(s\)/);
  assert.equal(r.usage.total, 24090);

  const quiet = [];
  await runSuite({ tests: [{ message: "a" }], trigger, newUserId: () => "u", log: (m) => quiet.push(m) });
  assert.ok(!quiet.join("\n").includes("Tokens"));
});
