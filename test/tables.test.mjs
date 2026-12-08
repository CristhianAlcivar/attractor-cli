import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../lib/api.mjs";
import { applyDataTables, loadTable, restoreTableRows, validateDataTablesSpec, validateResetTables } from "../lib/tables.mjs";
import { mockFetch, noSleep } from "./mock-fetch.mjs";

const dir = mkdtempSync(join(tmpdir(), "attractor-tables-"));
writeFileSync(join(dir, "agencias.csv"), "Ciudad,Dirección,Teléfono\nquito,Av. Amazonas 123,022345678\nguayaquil,Malecón 456,042345678\n");

const ctx = (api) => ({ api, workspace: "ws-1", specDir: dir, log: () => {}, NEW: "(nuevo)", mutate: (_d, fn) => fn() });

function client(routes) {
  const { fetch, calls } = mockFetch(routes);
  const c = createClient({ base: "https://x.test", clientId: "a", clientSecret: "b", fetch, sleep: noSleep });
  c.state.token = "t";
  return { ...c, calls };
}

test("loadTable marca searchable_columns como is_key y deja el teléfono como texto", () => {
  const { columns, rows } = loadTable({ name: "Agencias", csv: "agencias.csv", searchable_columns: ["ciudad"] }, dir);
  assert.deepEqual(columns.map((c) => [c.key, c.is_key, c.type]), [
    ["ciudad", true, "text"], ["direccion", false, "text"], ["telefono", false, "text"],
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].telefono, "022345678");
});

test("searchable_columns inexistente: error con las columnas disponibles", () => {
  assert.throws(() => loadTable({ name: "A", csv: "agencias.csv", searchable_columns: ["provincia"] }, dir), /Columnas: Ciudad/);
});

test("crea la tabla e importa el CSV", async () => {
  const c = client({
    "GET /api/data-tables": () => [],
    "POST /api/data-tables": () => ({ dtb_code: "tb-1", dtb_name: "Agencias" }),
    "POST /api/data-tables/tb-1/rows": () => ({ inserted: 2 }),
  });
  const codes = await applyDataTables([{ name: "Agencias", csv: "agencias.csv", searchable_columns: ["ciudad"] }], ctx(c.api));
  assert.deepEqual(codes, ["tb-1"]);
  const rows = c.calls.find((x) => x.path === "/api/data-tables/tb-1/rows");
  assert.equal(rows.body.mode, "replace");
  assert.equal(rows.body.rows.length, 2);
});

test("con code solo enlaza", async () => {
  const code = "11111111-2222-3333-4444-555555555555";
  const c = client({ "GET /api/data-tables": () => [{ dtb_code: code, dtb_name: "Tarifas" }] });
  assert.deepEqual(await applyDataTables([{ code }], ctx(c.api)), [code]);
  assert.equal(c.calls.filter((x) => x.method !== "GET").length, 0);
});

test("403 al crear: mensaje con lo que hay que hacer en el panel", async () => {
  const c = client({
    "GET /api/data-tables": () => [],
    "POST /api/data-tables": () => ({ status: 403, body: { success: false, error: "You do not have permission" } }),
  });
  await assert.rejects(applyDataTables([{ name: "Agencias", csv: "agencias.csv" }], ctx(c.api)), /DATA TABLES.*data_tables\[\]\.code/s);
});

test("validateDataTablesSpec exige csv o code", () => {
  const errs = validateDataTablesSpec([{ name: "X" }]);
  assert.ok(errs.some((e) => /falta csv/.test(e)));
});

test("con code y agent_access distinto: cambia el acceso de la tabla y lo verifica", async () => {
  const code = "11111111-2222-3333-4444-555555555555";
  let access = "read";
  const c = client({
    "GET /api/data-tables": () => [{ dtb_code: code, dtb_name: "Bloqueos", dtb_agent_access: access }],
    [`PUT /api/data-tables/${code}`]: (call) => { access = call.body.agent_access; return { dtb_code: code }; },
  });
  const plan = [];
  const codes = await applyDataTables([{ code, agent_access: "read_write" }],
    { ...ctx(c.api), mutate: (d, fn) => { plan.push(d); return fn(); }, sleep: async () => {} });
  assert.deepEqual(codes, [code]);
  assert.equal(access, "read_write");
  assert.match(plan[0], /"Bloqueos": acceso del agente read → read_write .*todos los agentes/);
  const put = c.calls.find((x) => x.method === "PUT");
  assert.deepEqual(put.body, { agent_access: "read_write" }, "solo cambia el acceso");
});

test("con code y el mismo agent_access: no escribe", async () => {
  const code = "11111111-2222-3333-4444-555555555555";
  const c = client({ "GET /api/data-tables": () => [{ dtb_code: code, dtb_name: "Bloqueos", dtb_agent_access: "read_write" }] });
  await applyDataTables([{ code, agent_access: "read_write" }], ctx(c.api));
  assert.equal(c.calls.filter((x) => x.method !== "GET").length, 0);
});

test("sin permiso de tablas: enlaza por code y avisa que agent_access no se aplicó", async () => {
  const code = "11111111-2222-3333-4444-555555555555";
  const c = client({ "GET /api/data-tables": () => ({ status: 403, body: { success: false } }) });
  const logs = [];
  const codes = await applyDataTables([{ code, agent_access: "read_write" }], { ...ctx(c.api), log: (m) => logs.push(m) });
  assert.deepEqual(codes, [code]);
  assert.ok(logs.some((m) => /agent_access NO se aplicó a 1111/.test(m)));
  assert.equal(c.calls.filter((x) => x.method !== "GET").length, 0);
});

test("validateDataTablesSpec acepta agent_access none", () => {
  assert.deepEqual(validateDataTablesSpec([{ code: "11111111-2222-3333-4444-555555555555", agent_access: "none" }]), []);
  assert.ok(validateDataTablesSpec([{ code: "11111111-2222-3333-4444-555555555555", agent_access: "write" }]).some((e) => /none, read o read_write/.test(e)));
});

test("testing.reset_tables: devuelve las filas a las del archivo con las columnas de la tabla", async () => {
  writeFileSync(join(dir, "clientes.csv"), "Cédula,Estado crédito\n1712345678,activa\n0923456781,activa\n");
  const columns = [{ key: "cedula", label: "cedula", type: "text", is_key: true }, { key: "tarjeta_credito_estado", label: "Estado crédito", type: "text" }];
  let rows = [{ cedula: "1712345678", tarjeta_credito_estado: "bloqueada" }, { cedula: "0923456781", tarjeta_credito_estado: "activa" }];
  const c = client({
    "GET /api/data-tables": () => [{ dtb_code: "11111111-2222-3333-4444-555555555555", dtb_name: "bn_demo_clientes", dtb_columns: columns }],
    "GET /api/data-tables/:id/rows": () => ({ rows: rows.map((d) => ({ dtr_data: d })), total: rows.length }),
    "POST /api/data-tables/:id/rows": (req) => { rows = req.body.rows; return { inserted: rows.length }; },
  });
  const args = { code: "11111111-2222-3333-4444-555555555555", file: "clientes.csv", specDir: dir, workspace: "ws-1" };
  const r = await restoreTableRows(c.api, args);
  assert.deepEqual(r, { name: "bn_demo_clientes", changed: true, before: 2, rows: 2 });
  assert.equal(rows[0].tarjeta_credito_estado, "activa");
  assert.equal(c.calls.find((x) => x.method === "POST").body.mode, "replace");
  assert.equal((await restoreTableRows(c.api, args)).changed, false, "igual al archivo: no escribe");

  writeFileSync(join(dir, "otro.csv"), "cedula,saldo\n1,2\n");
  await assert.rejects(restoreTableRows(c.api, { ...args, file: "otro.csv" }), /no están en la tabla «bn_demo_clientes»: saldo/);
  assert.deepEqual(validateResetTables([{ code: args.code }]), ["testing.reset_tables[0]: falta csv, el archivo con las filas iniciales"]);
  assert.deepEqual(validateResetTables([{ code: args.code, csv: "clientes.csv" }]), []);
});
