import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../lib/api.mjs";
import { describeSkillPlan, normalizeSkills, planSkills, similarSkills, skillWarnings, validateSkillsSpec, writeSkills } from "../lib/skills.mjs";
import { mockFetch, noSleep } from "./mock-fetch.mjs";

const CATALOG = [
  { code: "commercial-intelligence", name: "Inteligencia comercial", enabled: true, requiredTools: [], permissions: [] },
  { code: "product-discovery", name: "Descubrimiento de productos", enabled: true, requiredTools: [], permissions: [] },
  { code: "product-recommendation", name: "Recomendación de productos", enabled: true, requiredTools: ["products-catalog"], permissions: [] },
  { code: "retention-offer", name: "Oferta de retención", enabled: false, requiredTools: [], permissions: ["pricing.discount"] },
];
const link = (code, extra = {}) => ({ linkId: `l-${code}`, enabled: true, priority: null, config: {}, skill: { code }, ...extra });

test("validateSkillsSpec: códigos, objetos, repetidos y campos", () => {
  assert.deepEqual(validateSkillsSpec(undefined), []);
  assert.deepEqual(validateSkillsSpec(["commercial-intelligence", { skill: "product-discovery", enabled: false, priority: 80, config: {} }]), []);
  assert.match(validateSkillsSpec("product-discovery")[0], /lista/);
  const errs = validateSkillsSpec(["a", "a", "", { skill: "b", priority: 101, extra: 1, enabled: "sí" }]).join("\n");
  assert.match(errs, /«a» está repetido/);
  assert.match(errs, /skills\[2\]: escribe el código/);
  assert.match(errs, /priority: entero de 0 a 100/);
  assert.match(errs, /skills\[3\]\.extra: campo desconocido/);
  assert.match(errs, /enabled es true o false/);
  assert.match(validateSkillsSpec(Array.from({ length: 61 }, (_, i) => `s${i}`))[0], /máximo 60/);
});

test("planSkills: agrega, quita (la lista es el conjunto completo) y conserva prioridad y config", () => {
  const current = [link("commercial-intelligence", { priority: 90, config: { settings: { tone: "x" } } }), link("faq-resolution")];
  const p = planSkills(current, normalizeSkills(["commercial-intelligence", "product-discovery"]), CATALOG);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.add, ["product-discovery"]);
  assert.deepEqual(p.remove, ["faq-resolution"]);
  assert.deepEqual(p.changed, []);
  assert.deepEqual(p.body, [
    { skill: "commercial-intelligence", enabled: true, priority: 90, config: { settings: { tone: "x" } } },
    { skill: "product-discovery", enabled: true },
  ]);
  assert.equal(describeSkillPlan(p), "agregar product-discovery · quitar faq-resolution");

  const same = planSkills([link("product-discovery")], normalizeSkills(["product-discovery"]), CATALOG);
  assert.equal(same.changes, false);
  const toggled = planSkills([link("product-discovery")], normalizeSkills([{ skill: "product-discovery", enabled: false, priority: 10 }]), CATALOG);
  assert.deepEqual(toggled.changed, ["product-discovery (desactivar, prioridad — → 10)"]);
  assert.equal(planSkills([link("a")], [], null).remove[0], "a");
});

test("planSkills: código inexistente con parecidos y skill desactivado en el catálogo", () => {
  const p = planSkills([], normalizeSkills(["product-discvery", "retention-offer"]), CATALOG);
  assert.match(p.errors[0], /«product-discvery»: no existe en el catálogo \(parecidos: product-(discovery|recommendation)/);
  assert.match(p.errors[1], /«retention-offer»: está desactivado/);
  assert.deepEqual(similarSkills("commercial", CATALOG), ["commercial-intelligence"]);
});

test("skillWarnings: capacidad sin herramienta (con patrón) y permiso faltante solo si el agente restringe", () => {
  const caps = [{ id: "products-catalog", name: "Catálogo de productos", tools: ["catalog_*", "buscar_producto"] }];
  const skills = [CATALOG[2], { ...CATALOG[3], enabled: true }];
  const none = skillWarnings(skills, new Set(["consultar_saldo"]), undefined, caps);
  assert.equal(none.length, 1);
  assert.match(none[0], /product-recommendation: le falta una herramienta para Catálogo de productos/);
  assert.deepEqual(skillWarnings(skills, new Set(["catalog_search"]), undefined, caps), []);
  const restricted = skillWarnings(skills, new Set(["buscar_producto"]), [], caps);
  assert.deepEqual(restricted, ["retention-offer: bloqueado, el agente restringe permisos y no tiene pricing.discount"]);
});

test("writeSkills: PUT con el conjunto y relee; un skill de más es una diferencia", async () => {
  let saved = [];
  const { fetch, calls } = mockFetch({
    "PUT /api/service/:id/skills": (req) => { saved = req.body.skills.map((s) => link(s.skill, { enabled: s.enabled })); return saved; },
    "GET /api/service/:id/skills": () => saved,
  });
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  await writeSkills(c.api, "a1", [{ skill: "product-discovery", enabled: true }], { sleep: noSleep, delayMs: 0 });
  assert.deepEqual(calls.find((x) => x.method === "PUT").body, { skills: [{ skill: "product-discovery", enabled: true }] });

  const sticky = mockFetch({
    "PUT /api/service/:id/skills": () => [],
    "GET /api/service/:id/skills": () => [link("product-discovery"), link("faq-resolution")],
  });
  const c2 = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch: sticky.fetch, sleep: noSleep });
  c2.state.token = "t";
  await assert.rejects(() => writeSkills(c2.api, "a1", [{ skill: "product-discovery", enabled: true }], { sleep: noSleep, delayMs: 0 }), /Skills: .*codes/);
});
