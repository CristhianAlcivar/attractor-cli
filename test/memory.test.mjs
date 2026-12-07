import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../lib/api.mjs";
import { applyMemory, describeCustomerMemory, diffMemory, memoryPolicyFromSpec, parseRetention, validateMemorySpec } from "../lib/memory.mjs";
import { mockFetch, noSleep } from "./mock-fetch.mjs";

const SPEC = {
  customer: { enabled: true, retention: "12h", use_in: ["inbound_calls", "inbound_messages"], identify_by: ["phone", "cedula"], variable_names: { phone: ["numero_llamante"] } },
  conversation: { window: 12 },
};

test("retention: horas o días dentro de los límites de la plataforma", () => {
  assert.deepEqual(parseRetention("30d"), { value: 30, unit: "days" });
  assert.deepEqual(parseRetention("8760h"), { value: 8760, unit: "hours" });
  assert.equal(parseRetention("366d"), null);
  assert.equal(parseRetention("2 semanas"), null);
});

test("validación de spec.memory", () => {
  assert.deepEqual(validateMemorySpec(SPEC), []);
  const errs = validateMemorySpec({ customer: { use_in: [], identify_by: ["huella"], retention: "1y", variable_names: { phone: ["a", "b", "c", "d", "e", "f"] } }, conversation: { window: 99 }, otra: 1 });
  for (const re of [/use_in vacío/, /«huella» no es válido/, /retention/, /variable_names.phone/, /window: entero de 0 a 40/, /memory.otra/]) {
    assert.ok(errs.some((e) => re.test(e)), re);
  }
});

test("spec → memoryPolicy con los nombres de la plataforma, en el orden de la plataforma", () => {
  assert.deepEqual(memoryPolicyFromSpec(SPEC), {
    customer: { enabled: true, retention: { value: 12, unit: "hours" }, useIn: ["inbound_messages", "inbound_calls"], identifiers: ["cedula", "phone"], identifierKeys: { phone: ["numero_llamante"] } },
    conversation: { window: 12 },
  });
});

test("diffMemory compara listas como conjuntos y describe el cambio", () => {
  const want = memoryPolicyFromSpec(SPEC);
  assert.deepEqual(diffMemory({ customer: { ...want.customer, useIn: ["inbound_calls", "inbound_messages"] }, conversation: { window: 12 } }, want), []);
  assert.ok(diffMemory({}, want).includes("memoria del cliente: retention (— → 12h)"));
  assert.match(describeCustomerMemory(undefined), /encendida \(por defecto\): 30 días/);
  assert.equal(describeCustomerMemory({ enabled: false }), "memoria del cliente apagada");
});

test("applyMemory conserva el resto del perfil (PUT reemplaza el perfil completo)", async () => {
  let saved = { agentId: "s1", profile: { role: "Cajero", memoryPolicy: { customer: { customLabel: "socio" }, workflow: { share: "mapped" } } } };
  const { fetch, calls } = mockFetch({
    "GET /api/service/s1/profile": () => saved,
    "PUT /api/service/s1/profile": (req) => { saved = { ...saved, profile: req.body.profile }; return saved; },
  });
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  const diffs = await applyMemory(c.api, "s1", memoryPolicyFromSpec(SPEC), { delayMs: 0, sleep: noSleep });
  assert.ok(diffs.length);
  const put = calls.find((x) => x.method === "PUT").body.profile;
  assert.equal(put.role, "Cajero");
  assert.equal(put.memoryPolicy.customer.customLabel, "socio");
  assert.deepEqual(put.memoryPolicy.workflow, { share: "mapped" });
  assert.equal(put.memoryPolicy.customer.retention.unit, "hours");
  assert.equal(calls.some((x) => x.body?.specialization !== undefined), false, "no toca la especialización");

  assert.deepEqual(await applyMemory(c.api, "s1", memoryPolicyFromSpec(SPEC), { delayMs: 0, sleep: noSleep }), [], "segunda vez: sin cambios");
});
