#!/usr/bin/env node
// Aplica una especificación de agente (spec.json) en Attractor por la API pública.
// La spec es la fuente de verdad: si el agente no existe lo crea; si existe, calcula qué
// cambió y solo actualiza eso. Luego publica y corre las pruebas con sus expectativas.
//
//   acciones de datos → base de conocimiento → prompt (y lienzo) → configuración → agente → publicar → probar
//
// Uso:
//   node apply-agent.mjs <spec.json> [--dry-run] [--test-only] [--runs N]
//
//   --dry-run    Muestra el plan sin escribir nada. Con credenciales compara contra lo que hay
//                en la plataforma; sin ellas muestra el plan de creación.
//   --test-only  No cambia nada: solo corre las pruebas contra la versión publicada.
//   --runs N     Repite las pruebas N veces; un caso pasa si aprueba pass_threshold de ellas
//                (por defecto 2 de 3).
//   --tokens     Muestra los tokens que consumió cada turno de las pruebas y el total.
//   --voice      Pruebas de voz con Piper (PIPER_URL, por defecto http://localhost:8100). Con
//                ATTRACTOR_STT_URL el agente recibe la transcripción del audio.
//
// Códigos de salida: 0 todo bien · 1 error · 2 alguna prueba falló o algo no quedó enlazado.
//
// Variables de entorno (o archivo .env junto al spec):
//   ATTRACTOR_BASE_URL       p. ej. https://attractoragents.com  (sin /api)
//   ATTRACTOR_CLIENT_ID      atr_...   (Administración → Usuarios y permisos → Aplicaciones API)
//   ATTRACTOR_CLIENT_SECRET  atrs_...
//   ATTRACTOR_WORKSPACE      opcional: nombre o código del workspace (sin él, el por defecto).
//
// Sin dependencias: Node 18+ (fetch, FormData y Blob nativos).

import { readFile } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { applyProfileToEnv, normalizeBaseUrl } from "./profiles.mjs";
import {
  createClient, readService, serviceBody, findServiceByName as findService, configurationCodeOf,
  resolveWorkspace as resolveWs, withListedFields,
} from "./lib/api.mjs";
import { writeVerified, mergeIntegrations, subsetDiff } from "./lib/write.mjs";
import { applyMemory, memoryPolicyFromSpec, validateMemorySpec } from "./lib/memory.mjs";
import { validateIntegrationsSpec, resolveIntegrations, diffIntegrations } from "./lib/integrations.mjs";
import { applyDataTables, loadTable, restoreTableRows, validateDataTablesSpec, validateResetTables } from "./lib/tables.mjs";
import { verifyLinks } from "./lib/verify.mjs";
import { describeSkillPlan, normalizeSkills, planSkills, readAgentSkills, readCatalog, validateSkillsSpec, writeSkills } from "./lib/skills.mjs";
import { parseArgs } from "./lib/args.mjs";
import { createVoiceRunner, DEFAULT_PIPER_URL } from "./lib/voice.mjs";
import { createToolLogLookup, runSuite, triggerPlan, DEFAULT_PASS_THRESHOLD } from "./lib/testing.mjs";
import { triggerTurn as callTrigger } from "./lib/trigger.mjs";
import { cleanFlow, describeRouteSync, diffFlow, flowOf, orchestrates, sameFlow, specialistCodes, syncRouterTargets, validateFlow, validateFlowShape } from "./lib/flow.mjs";
import { PUBLISH_DELAY_NOTICE, readAgent } from "./lib/api.mjs";

const { flags, positional } = parseArgs(process.argv.slice(2), ["profile", "runs"]);
const PROFILE = typeof flags.profile === "string" ? flags.profile : undefined;
const [specPath] = positional;
const DRY_RUN = Boolean(flags["dry-run"]);
const TEST_ONLY = Boolean(flags["test-only"]);

if (!specPath) {
  console.error("Uso: node apply-agent.mjs <spec.json> [--dry-run] [--test-only] [--runs N] [--tokens] [--voice] [--profile <nombre>]");
  process.exit(1);
}
if (flags.runs !== undefined && !(Number.isInteger(Number(flags.runs)) && Number(flags.runs) >= 1 && Number(flags.runs) <= 10)) {
  console.error("✗ --runs es un entero de 1 a 10");
  process.exit(1);
}

const specDir = dirname(resolve(specPath));
loadDotEnv(resolve(specDir, ".env"));
// Credenciales: entorno → .env junto al spec → perfil (--profile, ATTRACTOR_PROFILE o el por
// defecto de `attractor login`). Con --profile explícito, el perfil manda.
try {
  const used = applyProfileToEnv(PROFILE);
  if (used) console.log(`· Perfil: ${used}`);
} catch (err) {
  fail(err.message);
}
const spec = JSON.parse(await readFile(specPath, "utf8"));

const BASE = normalizeBaseUrl(process.env.ATTRACTOR_BASE_URL || "");
const CLIENT_ID = process.env.ATTRACTOR_CLIENT_ID;
const CLIENT_SECRET = process.env.ATTRACTOR_CLIENT_SECRET;
const HAS_CREDENTIALS = Boolean(BASE && CLIENT_ID && CLIENT_SECRET);
let WORKSPACE = process.env.ATTRACTOR_WORKSPACE || "";

const PROMPT_KEYS = [
  "objective", "instructions", "tone", "language", "constraints",
  "initial_message", "scope_guard", "conversation_close_minutes",
  // Ajustes del prompt (answers) que la spec puede fijar; lo que no trae no se toca.
  "humanized_chat", "hide_ids_from_ai", "trace_enabled", "knowledge_graph", "callbacks", "channel_handoff",
];
const PROMPT_DEFAULTS = {
  instructions: "", tone: "", language: "es", constraints: "", initial_message: "",
  scope_guard: true, conversation_close_minutes: 10,
};
const NEW = "(nuevo)";
const WRITE_VERIFY_DELAY_MS = Number(process.env.ATTRACTOR_VERIFY_DELAY_MS ?? 2000);

validateSpec(spec);
const TESTS = normalizeTests(spec);
const MEMORY = memoryPolicyFromSpec(spec.memory);
const describeMemorySpec = () => JSON.stringify(spec.memory);
// Lienzo (spec.flow = ruta a un JSON como el que da `attractor flow get`).
// El router decide con routes[].targetNodeId: se toma de la arista que se ve en el editor, y el
// archivo se actualiza (salvo --dry-run) para que no vuelva el destino viejo.
function loadFlow(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const sync = syncRouterTargets(cleanFlow(raw));
  if (!sync.changes.length) return sync.flow;
  console.log(`· Lienzo: rutas sincronizadas con sus aristas:\n    ${sync.changes.map(describeRouteSync).join("\n    ")}`);
  if (!DRY_RUN) {
    writeFileSync(file, JSON.stringify(raw.agent ? { agent: raw.agent, ...sync.flow } : sync.flow, null, 2) + "\n");
    console.log(`· ${spec.flow} actualizado`);
  }
  return sync.flow;
}
const FLOW = spec.flow ? loadFlow(resolve(specDir, spec.flow)) : null;
if (FLOW) {
  const shape = validateFlowShape(FLOW);
  for (const w of shape.warnings) console.log(`⚠ Lienzo: ${w}`);
  if (shape.errors.length) fail(`El lienzo ${spec.flow} no es válido:\n  - ${shape.errors.join("\n  - ")}`);
}

// Integraciones: la key de Maps sale del entorno (api_key_env). Nunca se imprime.
const INTEGRATIONS = resolveIntegrations(spec.integrations, process.env);
for (const w of INTEGRATIONS.warnings) console.log(`⚠ ${w}`);
if (INTEGRATIONS.errors.length) {
  if (DRY_RUN) for (const e of INTEGRATIONS.errors) console.log(`⚠ ${e}`);
  else fail(INTEGRATIONS.errors.join("\n  "));
}

if (!DRY_RUN && !HAS_CREDENTIALS) {
  const missing = ["ATTRACTOR_BASE_URL", "ATTRACTOR_CLIENT_ID", "ATTRACTOR_CLIENT_SECRET"]
    .filter((k) => !process.env[k]);
  fail(`Faltan variables de entorno: ${missing.join(", ")}`);
}

// ---------------------------------------------------------------- HTTP

const client = createClient({ base: BASE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, workspace: WORKSPACE, log });
const api = (...a) => client.api(...a);

async function getToken() {
  try {
    await client.getToken();
  } catch (err) {
    fail(err.message);
  }
}

// Toda escritura pasa por aquí: en --dry-run solo se anota en el plan.
const plan = [];
async function mutate(description, fn) {
  plan.push(description);
  if (DRY_RUN) {
    log(`  → ${description}`);
    return NEW;
  }
  const out = await fn();
  log(`✓ ${description}`);
  return out;
}

// Escritura + relectura: la API a veces responde 400/500 y sí guarda, o tarda en reflejarlo.
const verified = (label, write, read, expected) =>
  writeVerified({ label, write, read, expected, log, delayMs: WRITE_VERIFY_DELAY_MS });

// ---------------------------------------------------------------- Lecturas

// El panel no muestra el código del workspace: se resuelve por nombre (o el por defecto)
// con la organización que trae el propio token.
async function resolveWorkspace() {
  const ws = await resolveWs(client, WORKSPACE).catch((err) => fail(err.message));
  WORKSPACE = ws.code;
  log(`· Workspace: ${ws.name} (${ws.code})`);
}

async function resolveModel() {
  const m = spec.model || {};
  if (m.code) return m.code;

  const providersData = await api("GET", "/provider");
  const providers = providersData.providers || providersData;
  const provider = providers.find((p) => eq(p.name, m.provider)) ||
    (m.provider ? null : providers[0]);
  if (!provider) fail(`No existe el proveedor "${m.provider}". Disponibles: ${providers.map((p) => p.name).join(", ")}`);

  const modelsData = await api("GET", `/model/provider/${provider.code}`);
  const models = modelsData.models || modelsData;
  const model = m.name ? models.find((x) => eq(x.name, m.name)) : models[0];
  if (!model) {
    fail(`No existe el modelo "${m.name ?? "(sin nombre)"}" en ${provider.name}. ` +
      `Disponibles: ${models.map((x) => x.name).join(", ")}`);
  }
  return model.code;
}

const findServiceByName = (name) => findService(api, name);

async function findKbByName(name) {
  const data = await api("GET", `/knowledge?page=1&limit=50&search=${encodeURIComponent(name)}`);
  return (data.knowledge_bases || []).find((k) => eq(k.name, name)) || null;
}

async function findDataActionByName(name) {
  const data = await api("GET", `/data-action?page=1&limit=50&search=${encodeURIComponent(name)}`);
  return (data.dataactions || data.items || []).find((d) => d.name === name) || null;
}

// ---------------------------------------------------------------- Acciones de datos

function dataActionBody(tool, existing) {
  const fields = (list) => (list || []).map((f) => ({
    name: f.name,
    type: f.type || "string",
    required: Boolean(f.required),
    description: f.description || "",
  }));
  return {
    name: tool.name,
    url: tool.url,
    method: tool.method,
    type: "BUSINESS",
    input_contract: fields(tool.input),
    output_contract: fields(tool.output),
    timeout: tool.timeout ?? 10,
    headers: tool.headers || [],
    query_strategy: tool.query_strategy || "auto",
    permission: tool.permission || "READ",
    ...(tool.requires_approval !== undefined ? { requires_approval: tool.requires_approval } : {}),
    auth_required: Boolean(tool.auth_profile),
    ...(tool.auth_profile ? { dat_auth_profile: tool.auth_profile } : {}),
    status: 1,
    // El enlace con prompts lo maneja el prompt (dataactions); al actualizar se conserva.
    ...(existing ? { prompts: existing.prompts || [] } : {}),
  };
}

function dataActionChanged(tool, d) {
  const want = dataActionBody(tool);
  const have = {
    url: d.url,
    method: String(d.method || "").toUpperCase(),
    input: normFields(d.inputContract),
    output: normFields(d.outputContract),
    timeout: Number(d.timeout ?? 10),
    query_strategy: d.queryStrategy || "auto",
    permission: d.permission || "READ",
    auth_profile: d.authProfile?.code ?? null,
    headers: JSON.stringify((d.headers || []).map((h) => [h.key, h.source, h.value ?? "", h.path ?? ""])),
  };
  const diffs = [];
  if (have.url !== want.url) diffs.push("url");
  if (have.method !== want.method) diffs.push("método");
  if (JSON.stringify(have.input) !== JSON.stringify(normFields(want.input_contract))) diffs.push("entrada");
  if (JSON.stringify(have.output) !== JSON.stringify(normFields(want.output_contract))) diffs.push("salida");
  if (have.timeout !== want.timeout) diffs.push("timeout");
  if (have.query_strategy !== want.query_strategy) diffs.push("query_strategy");
  if (have.permission !== want.permission) diffs.push("permiso");
  if (tool.requires_approval !== undefined && Boolean(d.requiresApproval) !== tool.requires_approval) diffs.push("aprobación");
  if ((tool.auth_profile ?? null) !== have.auth_profile) diffs.push("autenticación");
  const wantHeaders = JSON.stringify((want.headers || []).map((h) => [h.key, h.source, h.value ?? "", h.path ?? ""]));
  if (have.headers !== wantHeaders) diffs.push("headers");
  return diffs;
}

async function applyTools() {
  if (!spec.tools) return null; // la spec no maneja herramientas: no se tocan
  const codes = [];
  for (const tool of spec.tools) {
    const existing = HAS_CREDENTIALS ? await findDataActionByName(tool.name) : null;
    if (!existing) {
      const created = await mutate(`Acción de datos "${tool.name}" (${tool.method} ${tool.url}): crear`, () =>
        api("POST", "/data-action", { json: dataActionBody(tool) }));
      codes.push(created === NEW ? NEW : findCode(created));
      continue;
    }
    const diffs = dataActionChanged(tool, existing);
    if (diffs.length) {
      await mutate(`Acción de datos "${tool.name}": actualizar ${diffs.join(", ")}`, () =>
        api("PUT", `/data-action/${existing.code}`, { json: dataActionBody(tool, existing) }));
    } else {
      log(`· Acción de datos "${tool.name}": sin cambios`);
    }
    codes.push(existing.code);
  }
  return codes;
}

// ---------------------------------------------------------------- Base de conocimiento

async function applyKnowledgeBase() {
  const kb = spec.knowledge_base;
  if (!kb) return null; // la spec no maneja KB: no se toca
  if (kb.code) return [kb.code];

  const existing = HAS_CREDENTIALS ? await findKbByName(kb.name) : null;
  if (existing) {
    log(`· Base de conocimiento existente: ${existing.name} (${existing.code})`);
    if (hasContent(kb)) {
      log("  · ya existía: no vuelvo a subir documentos para no duplicarlos. Cámbialos desde el panel.");
    }
    return [existing.code];
  }

  const created = await mutate(`Base de conocimiento "${kb.name}": crear (${describeKb(kb)})`, () =>
    api("POST", "/knowledge", { json: { name: kb.name, description: kb.description || "", status: 1 } }));
  if (created === NEW) return [NEW];
  const kbCode = findCode(created);

  // Archivos (pdf, docx, txt, md, html): texto completo dentro del contexto (CAG, ~60.000 caracteres).
  for (const file of kb.files || []) {
    const path = resolve(specDir, file);
    const form = new FormData();
    form.append("file", new Blob([await readFile(path)]), basename(path));
    form.append("kb_code", kbCode);
    form.append("source", basename(path));
    const data = await api("POST", "/knowledge/document/ingest", { form });
    log(`  · archivo ${basename(path)}: ${data.chars ?? "?"} caracteres`);
  }

  for (const t of kb.texts || []) {
    await api("POST", "/knowledge/document", {
      json: { knowledge_base: kbCode, kind: "file", source: t.title, content: t.content, status: 1 },
    });
    log(`  · texto "${t.title}"`);
  }

  // Artículos: fragmentos con embeddings que el agente busca con search_knowledge.
  for (const a of kb.articles || []) {
    const doc = await api("POST", "/knowledge/document", {
      json: { knowledge_base: kbCode, kind: "article", source: a.title, status: 1 },
    });
    const docCode = findCode(doc);
    const chunks = splitText(a.content).map((kc_text) => ({ kc_document: docCode, kc_text }));
    await api("POST", "/knowledge/chunk/bulk", { json: chunks });
    log(`  · artículo "${a.title}": ${chunks.length} fragmentos`);
  }
  return [kbCode];
}

// ---------------------------------------------------------------- Prompt

// Respuestas del prompt que maneja la spec. Al crear se rellenan con los valores por
// defecto; al actualizar solo se tocan las claves que la spec trae.
function specAnswers({ withDefaults }) {
  const out = {};
  for (const k of PROMPT_KEYS) {
    if (spec[k] !== undefined) out[k] = spec[k];
    else if (withDefaults && k in PROMPT_DEFAULTS) out[k] = PROMPT_DEFAULTS[k];
  }
  if (spec.tools) {
    out.tool_guidance = Object.fromEntries(spec.tools.map((t) => [t.name, t.description]));
  }
  const f = spec.idle_followup;
  if (f) {
    if (f.enabled !== undefined) out.messaging_idle_followup_enabled = f.enabled;
    if (f.hours !== undefined) out.messaging_idle_followup_hours = f.hours;
    if (f.message !== undefined) out.messaging_idle_followup_message = f.message;
  }
  return out;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

async function createPrompt(dataActionCodes, tableCodes) {
  const body = {
    name: spec.name,
    role: "system",
    type: "chat",
    max_tokens: spec.max_tokens ?? 1024,
    status: 1,
    dataactions: (dataActionCodes || []).filter((c) => c !== NEW),
    conclusions: [],
    content: "",
    template: "agent",
    // El prompt de tipo «agent» se guarda siempre con answers y objective.
    answers: {
      design_mode: "prompt",
      direction: "inbound",
      initiator: "human",
      send_data: false,
      trace_enabled: false,
      hide_ids_from_ai: true,
      knowledge_graph: { enabled: false, context: false },
      ...specAnswers({ withDefaults: true }),
      data_tables: (tableCodes || []).filter((c) => c !== NEW),
      ...(FLOW ? { design_mode: "hybrid", flowData: stampFlow(FLOW), flow_data: stampFlow(FLOW) } : {}),
    },
  };
  const data = await mutate(`Prompt "${spec.name}": crear${FLOW ? " (con lienzo)" : ""}`, () => api("POST", "/prompt", { json: body }));
  return data === NEW ? NEW : findCode(data);
}

async function updatePrompt(promptCode, dataActionCodes, tableCodes) {
  const current = await api("GET", `/prompt/${promptCode}`);
  const answers = current.answers || {};
  const wanted = specAnswers({ withDefaults: false });
  const diffs = [];
  const nextAnswers = { ...answers };

  for (const [k, v] of Object.entries(wanted)) {
    if (k === "tool_guidance") {
      const merged = { ...(answers.tool_guidance || {}), ...v };
      if (JSON.stringify(merged) !== JSON.stringify(answers.tool_guidance || {})) {
        diffs.push("guía de herramientas");
        nextAnswers.tool_guidance = merged;
      }
      continue;
    }
    // Objetos (callbacks, channel_handoff, knowledge_graph): se compara y se combina solo lo
    // que la spec trae; el backend completa el resto con sus valores por defecto.
    if (isPlainObject(v)) {
      if (subsetDiff(v, answers[k]).length) {
        diffs.push(k);
        nextAnswers[k] = { ...(isPlainObject(answers[k]) ? answers[k] : {}), ...v };
      }
      continue;
    }
    if (JSON.stringify(answers[k]) !== JSON.stringify(v)) {
      diffs.push(k);
      nextAnswers[k] = v;
    }
  }

  // Tablas de datos: se enlazan en answers.data_tables (lista de códigos).
  if (tableCodes) {
    const have = [...(answers.data_tables || [])].map((t) => t?.code ?? t).sort();
    const want = [...new Set(tableCodes)].filter((c) => c !== NEW).sort();
    if (JSON.stringify(have) !== JSON.stringify(want) || tableCodes.includes(NEW)) {
      diffs.push(`tablas de datos (${have.length} → ${new Set(tableCodes).size})`);
      nextAnswers.data_tables = want;
    }
  }

  // Lienzo: flowData y flow_data se guardan siempre iguales.
  let flowChanged = false;
  if (FLOW) {
    const have = flowOf(current);
    if (!sameFlow(have, FLOW) || !sameFlow(answers.flow_data, answers.flowData)) {
      const changes = diffFlow(have, FLOW);
      diffs.push(`lienzo (${changes.length ? `${changes.length} cambio(s)` : "flowData y flow_data distintos"})`);
      for (const c of changes) log(`    ${c}`);
      nextAnswers.flowData = stampFlow(FLOW);
      nextAnswers.flow_data = nextAnswers.flowData;
      flowChanged = true;
    }
    // La orquestación no depende de design_mode: se activa si hay algún router o subflow.
    if (!orchestrates(FLOW)) log("⚠ Lienzo: no tiene nodos router ni subflow; la plataforma no orquesta con él.");
  }

  const body = {};
  const expected = {};
  if (diffs.length) {
    body.answers = nextAnswers;
    // Se verifica solo lo que la spec cambió: el backend puede normalizar el resto.
    expected.answers = Object.fromEntries([...Object.keys(wanted), "data_tables"]
      .filter((k) => JSON.stringify(answers[k]) !== JSON.stringify(nextAnswers[k]))
      .map((k) => [k, isPlainObject(wanted[k]) ? wanted[k] : nextAnswers[k]]));
    if (flowChanged) {
      const { updatedAt: _u, ...f } = nextAnswers.flowData;
      expected.answers.flowData = f;
      expected.answers.flow_data = f;
    }
  }

  if (dataActionCodes) {
    const have = (current.dataactions || []).map((d) => d.code ?? d).sort();
    const want = [...new Set(dataActionCodes)].sort();
    if (JSON.stringify(have) !== JSON.stringify(want)) {
      diffs.push(`herramientas (${have.length} → ${want.length})`);
      body.dataactions = want.filter((c) => c !== NEW);
      expected.dataactions = body.dataactions;
    }
  }
  if (spec.max_tokens !== undefined && Number(current.max_tokens) !== spec.max_tokens) {
    diffs.push("max_tokens");
    body.max_tokens = spec.max_tokens;
    expected.max_tokens = spec.max_tokens;
  }

  if (!diffs.length) {
    log("· Prompt: sin cambios");
    return false;
  }
  // service-service revisa nombres duplicados aun sin `name` (y sin nombre la
  // consulta coincide con cualquier prompt): se reenvía el nombre actual.
  if (current.name) body.name = current.name;
  await mutate(`Prompt: actualizar ${diffs.join(", ")}`, () => verified("Prompt",
    () => api("PUT", `/prompt/${promptCode}`, { json: body }),
    () => api("GET", `/prompt/${promptCode}`),
    expected));
  return true;
}

// ---------------------------------------------------------------- Configuración

async function createConfiguration(modelCode, promptCode) {
  // El nombre de la configuración es único en toda la plataforma: le agrego un sufijo.
  const name = `${spec.name} · ${randomBytes(3).toString("hex")}`;
  const data = await mutate(`Configuración "${name}": crear`, () => api("POST", "/configuration", {
    json: {
      name,
      model: modelCode,
      category: "chat",
      temperature: spec.temperature ?? 0.5,
      timezone: spec.timezone || "America/Guayaquil",
      status: 1,
      prompts: [promptCode],
    },
  }));
  return data === NEW ? NEW : findCode(data);
}

async function updateConfiguration(cfg) {
  const diffs = [];
  const next = {
    name: cfg.name,
    model: cfg.model?.code,
    temperature: Number(cfg.temperature),
    timezone: cfg.timezone,
    prompts: (cfg.prompts || []).map((p) => p.code),
    status: cfg.status ?? 1,
  };
  if (spec.model) {
    const modelCode = await resolveModel();
    if (modelCode !== next.model) { diffs.push("modelo"); next.model = modelCode; }
  }
  if (spec.temperature !== undefined && spec.temperature !== next.temperature) {
    diffs.push(`temperatura (${next.temperature} → ${spec.temperature})`);
    next.temperature = spec.temperature;
  }
  if (spec.timezone && spec.timezone !== next.timezone) {
    diffs.push("zona horaria");
    next.timezone = spec.timezone;
  }
  if (!diffs.length) {
    log("· Configuración: sin cambios");
    return false;
  }
  await mutate(`Configuración: actualizar ${diffs.join(", ")}`, () => verified("Configuración",
    () => api("PUT", `/configuration/${cfg.code}`, { json: next }),
    () => api("GET", `/configuration/${cfg.code}`),
    { model: { code: next.model }, temperature: next.temperature, timezone: next.timezone }));
  return true;
}

// ---------------------------------------------------------------- Agente (servicio)

// PUT /service con relectura. `patch.integrations` es un cambio parcial: se combina con lo
// guardado (el backend reemplaza el objeto entero) y se conserva http_trigger.
async function putService(service, patch) {
  const body = { ...patch };
  const expected = {};
  if (patch.integrations) {
    body.integrations = mergeIntegrations(service.integrations, patch.integrations);
    expected.integrations = patch.integrations;
  }
  if (patch.description !== undefined) expected.description = patch.description;
  if (patch.kbs) expected.kbs = patch.kbs;
  return verified("Agente",
    () => api("PUT", `/service/${service.code}`, { json: serviceBody(service, body) }),
    () => readService(api, service.code),
    expected);
}

async function createService(configurationCode, kbs) {
  if (INTEGRATIONS.keyFromAgent && !DRY_RUN) {
    fail(`Google Maps: el agente es nuevo y no tiene key; define ${spec.integrations.google_maps.api_key_env}.`);
  }
  const extras = [spec.channel && "desplegar en el canal", ...INTEGRATIONS.notes].filter(Boolean);
  const data = await mutate(`Agente "${spec.name}": crear${extras.length ? ` (${extras.join("; ")})` : ""}`, () =>
    api("POST", "/service", {
      json: {
        name: spec.name,
        description: spec.description || "",
        configuration: configurationCode,
        status: 1,
        kbs: (kbs || []).filter((c) => c !== NEW),
        ...(spec.channel ? { channel: spec.channel } : {}),
        ...(INTEGRATIONS.patch ? { integrations: INTEGRATIONS.patch } : {}),
      },
    }));
  return data === NEW ? NEW : (data.service?.code || findCode(data));
}

async function updateService(service, kbs) {
  const diffs = [];
  const patch = {};
  if (spec.description !== undefined && (service.description ?? "") !== spec.description) {
    diffs.push("descripción");
    patch.description = spec.description;
  }
  if (kbs) {
    const have = (service.kbs || []).map((k) => k.code).sort();
    const want = [...new Set(kbs)].sort();
    if (JSON.stringify(have) !== JSON.stringify(want)) {
      diffs.push("base de conocimiento");
      patch.kbs = want.filter((c) => c !== NEW);
    }
  }
  if (INTEGRATIONS.keyFromAgent && !service.integrations?.google_maps?.api_key) {
    const msg = `Google Maps: el agente no tiene key y no está ${spec.integrations.google_maps.api_key_env} para dársela.`;
    if (DRY_RUN) log(`⚠ ${msg}`); else fail(msg);
  }
  if (INTEGRATIONS.patch) {
    const intgDiffs = diffIntegrations(service.integrations, INTEGRATIONS.patch);
    if (intgDiffs.length) {
      diffs.push(...intgDiffs);
      patch.integrations = INTEGRATIONS.patch;
    } else {
      log(`· Integraciones: sin cambios (${INTEGRATIONS.notes.join("; ")})`);
    }
  }
  if (spec.channel && !(service.channels || []).some((c) => c.code === spec.channel)) {
    diffs.push("canal");
    patch.channel = spec.channel;
  }
  if (!diffs.length) {
    log("· Agente: sin cambios");
    return false;
  }
  await mutate(`Agente: actualizar ${diffs.join(", ")}`, () => putService(service, patch));
  return true;
}

async function publish(serviceCode, replacesVersion) {
  const data = await mutate("Publicar", () => api("POST", `/service/${serviceCode}/publish`, { json: {} }));
  if (data === NEW) return;
  log(`  · versión ${data.version ?? "?"}`);
  if (replacesVersion) log(`  ${PUBLISH_DELAY_NOTICE}`);
}

// ---------------------------------------------------------------- Pruebas

// Enciende el disparador HTTP si está apagado, sin token válido o en modo callback (las pruebas
// necesitan la respuesta en la misma llamada). Devuelve el token y cómo dejarlo al terminar.
async function ensureTrigger(serviceCode, { keep = Boolean(spec.http_trigger?.keep) } = {}) {
  const service = await readService(api, serviceCode);
  const p = triggerPlan(service.integrations?.http_trigger, {
    keep, newToken: () => randomBytes(24).toString("hex"),
  });
  if (!p.change) return { token: p.token, restore: null };
  await putService(service, { integrations: { http_trigger: p.change } });
  log(`· Disparador HTTP encendido para las pruebas (${p.why})`);
  return { token: p.token, restore: p.restore };
}

async function restoreTrigger(serviceCode, trigger) {
  const service = await readService(api, serviceCode);
  await putService(service, { integrations: { http_trigger: trigger } });
  log(trigger.enabled
    ? "· Disparador HTTP devuelto a su configuración anterior"
    : "· Disparador HTTP apagado (usa http_trigger.keep para dejarlo encendido)");
}

// Un turno por el disparador (lib/trigger.mjs).
const triggerTurn = (serviceCode, token, message, userId) =>
  callTrigger({ base: BASE, serviceCode, token, message, userId });

// Pruebas de voz (--voice o testing.voice.enabled): Piper dice el mensaje y la respuesta.
function voiceRunner() {
  const cfg = spec.testing?.voice || {};
  if (!flags.voice && !cfg.enabled) return null;
  const sttEnv = cfg.stt_url_env || "ATTRACTOR_STT_URL";
  return createVoiceRunner({
    piperUrl: cfg.piper_url || process.env.PIPER_URL || DEFAULT_PIPER_URL,
    voice: cfg.voice,
    speed: cfg.speed,
    sttUrl: process.env[sttEnv] || null,
    language: cfg.language || "es-ES",
    outDir: resolve(specDir, cfg.out_dir || "voz-pruebas"),
    strict: cfg.strict !== false,
  });
}

// testing.reset_tables: las filas vuelven a las del archivo antes de cada corrida (no enlaza la
// tabla al agente). Si falla (p. ej. sin permiso DATA TABLES) se avisa una vez y las pruebas siguen.
const RESETS = spec.testing?.reset_tables || [];
let resetBroken = false;
async function resetTables() {
  if (resetBroken) return;
  for (const t of RESETS) {
    const file = t.csv;
    const label = t.name || t.code;
    try {
      const r = await restoreTableRows(api, { code: t.code, name: t.name, file, specDir, workspace: WORKSPACE });
      log(r.changed
        ? `· Tabla «${r.name}» restaurada desde ${file} antes de las pruebas (${r.before} → ${r.rows} filas)`
        : `· Tabla «${r.name}»: ya está como ${file}`);
    } catch (err) {
      resetBroken = true;
      log(`⚠ No pude restaurar la tabla ${label} desde ${file}: ${err.message}`);
      log("  Restáurala a mano en el panel antes de correr las pruebas: las que dependen de esos datos pueden fallar.");
      return;
    }
  }
}

async function runTests(serviceCode, token, voice) {
  const runs = Number(flags.runs ?? spec.testing?.runs ?? 1);
  // Con testing.via, serviceCode es el del raíz: su lienzo (no el FLOW de esta spec).
  const flow = (VIA ? null : FLOW) || flowOf((await readAgent(api, serviceCode).catch(() => ({})))?.prompt);
  if (voice) log(`\n· Pruebas de voz: ${voice.describe()}`);
  const { failed } = await runSuite({
    voice,
    tests: TESTS,
    runs,
    passThreshold: spec.testing?.pass_threshold ?? DEFAULT_PASS_THRESHOLD,
    // Con lienzo se muestran las herramientas de cada turno (las de los subflows se registran
    // con el serviceId del raíz).
    showTools: spec.testing?.show_tools ?? orchestrates(flow),
    showUsage: Boolean(flags.tokens) || spec.testing?.show_tokens === true,
    trigger: (message, userId) => triggerTurn(serviceCode, token, message, userId),
    // Se buscan en el raíz y en los especialistas del lienzo (ver lib/toollogs.mjs).
    lookupTools: createToolLogLookup(api, { serviceCodes: [serviceCode, ...specialistCodes(flow)], sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }),
    newUserId: () => `prueba-${randomBytes(4).toString("hex")}`,
    beforeRun: RESETS.length ? () => resetTables() : null,
    agentName: VIA ? `${VIA} → ${spec.name}` : spec.name,
    log,
  });
  return failed;
}

// testing.via: las pruebas de un especialista que solo trabaja dentro de un lienzo van por el
// agente raíz, con el contexto compartido que le llega ahí. Suelto se comporta distinto.
const VIA = typeof spec.testing?.via === "string" ? spec.testing.via.trim() : "";
// agents-ai guarda el especialista resuelto ORCH_AGENT_CACHE_TTL segundos (60 por defecto) en
// los turnos que no son del playground: tras cambiarlo hay que esperar para probar lo nuevo.
const AGENT_CACHE_MS = 61_000;
// Tras publicar, el disparador puede seguir respondiendo con la versión anterior ese mismo rato.
async function waitForNewVersion(reason) {
  log(`· Espero ${Math.round(AGENT_CACHE_MS / 1000)} s: ${reason}`);
  await new Promise((r) => setTimeout(r, AGENT_CACHE_MS));
}

/**
 * Agentes del workspace cuyo lienzo usa a este como especialista (hasta 50, para avisar que
 * probarlo suelto no refleja cómo trabaja ahí). Si algo falla, lista vacía: es solo un aviso.
 */
async function rootsUsing(code) {
  try {
    const data = await api("GET", "/service?page=1&limit=50");
    const others = (data.services || data.items || []).filter((s) => s.code !== code);
    const out = [];
    for (let i = 0; i < others.length; i += 5) {
      const batch = await Promise.all(others.slice(i, i + 5).map(async (s) => {
        const { prompt } = await readAgent(api, s.code).catch(() => ({}));
        return specialistCodes(flowOf(prompt)).includes(code) ? s.name : null;
      }));
      out.push(...batch.filter(Boolean));
    }
    return out;
  } catch {
    return [];
  }
}

/** El agente raíz de testing.via, comprobando que este especialista esté en su lienzo. */
async function viaTarget(specialistCode) {
  const root = await findServiceByName(VIA);
  if (!root) throw new Error(`testing.via: no existe el agente «${VIA}» en este workspace.`);
  if (root.code === specialistCode) throw new Error("testing.via apunta al mismo agente; quítalo para probarlo suelto.");
  const { prompt } = await readAgent(api, root.code);
  const flow = flowOf(prompt);
  if (!specialistCodes(flow).includes(specialistCode)) {
    throw new Error(`testing.via: «${VIA}» no tiene a «${spec.name}» en ningún subflow de su lienzo; sus pruebas no llegarían a este agente.`);
  }
  return { code: root.code, published: root.publishedVersion != null };
}

// ---------------------------------------------------------------- Skills

// `skills` es el conjunto completo: apply deja exactamente esos (PUT) y quita los demás. Sin el
// campo no se tocan. Se aplican en vivo: no cambian la versión ni obligan a publicar.
const SKILLS = Array.isArray(spec.skills) ? normalizeSkills(spec.skills) : null;
let skillCatalog = null;
// Errores que en --dry-run se muestran sin cortar la simulación; al final hacen salir con código 1,
// para que un script o CI que valida con el dry-run los detecte.
const dryRunErrors = [];

// Antes de escribir nada: un código que no existe detiene apply sin dejar el agente a medias.
async function checkSkillCatalog() {
  if (!SKILLS?.length) return;
  try {
    skillCatalog = await readCatalog(api);
  } catch (err) {
    fail(`No se pudo leer el catálogo de skills: ${err.status === 403 ? "a la aplicación API le falta SERVICE (leer)" : err.message}`);
  }
  const { errors } = planSkills([], SKILLS, skillCatalog);
  if (errors.length) {
    if (DRY_RUN) for (const e of errors) { log(`✗ ${e}`); dryRunErrors.push(e); }
    else fail(`Skills de la spec:\n  - ${errors.join("\n  - ")}`);
  }
}

async function applySkills(serviceCode) {
  if (!SKILLS) return;
  // Con un código inválido, apply real se detiene antes de escribir: el plan no lo lista como aplicable.
  if (DRY_RUN && skillCatalog && planSkills([], SKILLS, skillCatalog).errors.length) {
    log("· Skills: no se aplicarían, la spec tiene skills con errores (ver ✗ arriba)");
    return;
  }
  const current = serviceCode === NEW ? [] : await readAgentSkills(api, serviceCode)
    .catch((err) => fail(`No se pudieron leer los skills del agente: ${err.message}`));
  const p = planSkills(current, SKILLS, null);
  if (!p.changes) {
    log(`· Skills: sin cambios (${SKILLS.length ? SKILLS.map((x) => x.skill).join(", ") : "ninguno"})`);
    return;
  }
  await mutate(`Skills: ${describeSkillPlan(p)}`, () =>
    writeSkills(api, serviceCode, p.body, { delayMs: WRITE_VERIFY_DELAY_MS, log }));
}

// ---------------------------------------------------------------- Main

async function main() {
  if (DRY_RUN && !HAS_CREDENTIALS) return offlinePlan();

  await getToken();
  await resolveWorkspace();
  if (DRY_RUN) log("Simulación (--dry-run): no se escribe nada.\n");

  let service = await findServiceByName(spec.name);
  let serviceCode = service?.code;
  let changed = false;
  let replacedVersion = false; // se publicó encima de una versión que ya respondía
  let links = null; // lo que la spec enlaza, para verificarlo al final

  if (TEST_ONLY) {
    if (!service) fail(`No existe el agente "${spec.name}" en este workspace.`);
  } else {
    if (FLOW) {
      const check = await validateFlow(api, FLOW, { rootCode: service?.code, workspace: WORKSPACE });
      for (const w of check.warnings) log(`⚠ Lienzo: ${w}`);
      for (const sf of check.subflows) {
        log(`· Lienzo: subflow «${sf.label}» → ${sf.agent}: ${sf.allowed.length} herramienta(s)${sf.missing.length ? `, ${sf.missing.length} no disponible(s)` : " disponibles"}`);
      }
      if (check.errors.length) fail(`El lienzo no se puede aplicar:\n  - ${check.errors.join("\n  - ")}`);
    }
    await checkSkillCatalog();
    const dataActionCodes = await applyTools();
    const kbs = await applyKnowledgeBase();
    const tableCodes = await applyDataTables(spec.data_tables, {
      api, workspace: WORKSPACE, specDir, mutate, log, NEW, offline: !HAS_CREDENTIALS,
    }).catch((err) => fail(err.message));
    links = {
      tools: (spec.tools || []).map((t, i) => ({ name: t.name, code: dataActionCodes?.[i] })),
      tables: (spec.data_tables || []).map((t, i) => ({ label: t.name || t.code, code: tableCodes?.[i] })),
      kbs: (kbs || []).filter((c) => c !== NEW),
      integrations: INTEGRATIONS.patch,
      skills: SKILLS?.map((x) => x.skill),
    };

    if (!service) {
      log(`· El agente "${spec.name}" no existe: se crea.`);
      const modelCode = await resolveModel();
      const promptCode = await createPrompt(dataActionCodes, tableCodes);
      const configurationCode = await createConfiguration(modelCode, promptCode);
      serviceCode = await createService(configurationCode, kbs);
      changed = true;
      if (MEMORY) {
        if (serviceCode === NEW) await mutate(`Memoria: ${describeMemorySpec()}`, async () => {});
        else await applyMemory(api, serviceCode, MEMORY, { mutate, log, delayMs: WRITE_VERIFY_DELAY_MS });
      }
      await applySkills(serviceCode);
    } else {
      log(`· El agente "${spec.name}" existe (${service.code}): comparo con la spec.`);
      service = withListedFields(await readService(api, service.code), service);
      const cfg = await api("GET", `/configuration/${configurationCodeOf(service)}`);
      const promptCode = cfg.prompts?.[0]?.code;
      if (!promptCode) fail("La configuración del agente no tiene prompt; revísalo en el panel.");
      changed = (await updatePrompt(promptCode, dataActionCodes, tableCodes)) || changed;
      changed = (await updateConfiguration(cfg)) || changed;
      changed = (await updateService(service, kbs)) || changed;
      // La memoria vive en el perfil del agente y se aplica en vivo: no hace falta publicar.
      if (MEMORY) await applyMemory(api, service.code, MEMORY, { mutate, log, delayMs: WRITE_VERIFY_DELAY_MS });
      await applySkills(service.code);
      if (dataActionCodes && plan.some((p) => p.startsWith("Acción de datos"))) changed = true;
    }

    const neverPublished = service && service.publishedVersion == null;
    if (spec.publish === false) {
      log("· Sin publicar (publish: false)");
    } else if (changed || neverPublished) {
      replacedVersion = service?.publishedVersion != null;
      await publish(serviceCode, replacedVersion);
    } else {
      log("· Nada que publicar");
    }
  }

  if (DRY_RUN) {
    log(plan.length ? `\n${plan.length} cambio(s) pendiente(s).` : dryRunErrors.length ? "\nSin otros cambios pendientes." : "\nLa plataforma ya coincide con la spec.");
    if (TESTS.length) log(`Al aplicar se correrían ${TESTS.length} prueba(s)${RESETS.length ? `, antes restaurando ${RESETS.map((t) => t.name || t.code).join(", ")}` : ""}.`);
    if (dryRunErrors.length) fail(`La spec no se puede aplicar: ${dryRunErrors.length} error(es) (ver ✗ arriba).`);
    return;
  }

  // Relee el agente y confirma que todo lo de la spec quedó enlazado.
  let missing = [];
  if (links) {
    const result = await verifyLinks(api, serviceCode, links);
    missing = result.missing;
    if (missing.length) {
      log(`\n✗ No quedó enlazado: ${missing.join("; ")}.`);
      log("  El agente no tiene esas herramientas o datos aunque la spec los declare: puede decir que");
      log("  los usó e inventar el resultado. Vuelve a aplicar la spec o enlázalos en el panel.");
    } else if (result.linked.length) {
      log(`· Verificado: ${result.linked.length} enlace(s) en su lugar (${result.linked.join("; ")})`);
    }
  }

  let failed = 0;
  if (TESTS.length) {
    const published = spec.publish !== false || (service && service.publishedVersion != null);
    let target = serviceCode;
    let skip = published ? null : "· Pruebas omitidas: el agente no tiene versión publicada y el disparador usa esa.";
    if (!skip && VIA) {
      const via = await viaTarget(serviceCode).catch((err) => fail(err.message));
      target = via.code;
      if (!via.published) skip = `· Pruebas omitidas: «${VIA}» (testing.via) no tiene versión publicada y el disparador usa esa.`;
      else log(`\n· Pruebas por el lienzo de «${VIA}» (testing.via): cada mensaje va al raíz y llega a «${spec.name}» con el contexto compartido`);
      if (!skip && changed) {
        await waitForNewVersion("la plataforma guarda el especialista en caché y si no usaría la versión anterior");
      }
    }
    if (!skip && !VIA) {
      const roots = await rootsUsing(serviceCode);
      if (roots.length) {
        log(`\n⚠ «${spec.name}» es especialista en el lienzo de ${roots.map((r) => `«${r}»`).join(", ")}. Suelto no recibe el contexto `
          + "compartido ni las reglas del lienzo, así que estas pruebas pueden fallar aunque allí funcione (o al revés). "
          + `Si solo trabaja dentro del lienzo, pon "testing": { "via": "${roots[0]}" } para probarlo por el raíz.`);
      }
    }
    if (skip) {
      log(skip);
    } else {
      // Piper se comprueba antes de tocar el disparador: si no responde, no queda encendido.
      const voice = voiceRunner();
      if (voice) await voice.preflight().catch((err) => fail(err.message));
      // Con testing.via ya se esperó arriba.
      if (replacedVersion && !VIA) await waitForNewVersion("tras publicar, la versión anterior puede seguir respondiendo y las pruebas la evaluarían");
      // El disparador del raíz se deja como estaba (http_trigger.keep es de este agente).
      const { token, restore } = await ensureTrigger(target, VIA ? { keep: false } : undefined);
      try {
        failed = await runTests(target, token, voice);
      } catch (err) {
        log(`✗ ${err.message}`);
        failed = Math.max(failed, 1);
      } finally {
        if (restore) await restoreTrigger(target, restore);
        else if (!VIA && spec.http_trigger?.keep) {
          log(`· Disparador HTTP encendido: POST ${BASE}/api/agents/${serviceCode}/trigger (token en el panel)`);
        }
      }
    }
  }

  // keep: false explícito = el disparador queda apagado al terminar, haya pruebas o no y aunque ya
  // estuviera encendido antes. Sin keep, se deja como estaba.
  if (spec.http_trigger?.keep === false && serviceCode && serviceCode !== NEW) {
    const fresh = await readService(api, serviceCode);
    const current = fresh.integrations?.http_trigger;
    if (current?.enabled) {
      await mutate("Disparador HTTP: apagar (http_trigger.keep: false)",
        () => putService(fresh, { integrations: { http_trigger: { ...current, enabled: false } } }));
    }
  }

  log("\nListo.");
  log(`  Agente: ${serviceCode}`);
  log(`  Probar: ${BASE}/agents/${serviceCode}/playground`);
  if (failed) log(`\n✗ ${failed} prueba(s) fallaron. Ajusta la spec y vuelve a aplicarla.`);
  if (missing.length) log(`\n✗ Falta enlazar: ${missing.join("; ")}`);
  if (failed || missing.length) process.exit(2);
}

function offlinePlan() {
  log("Simulación (--dry-run) sin credenciales: plan de creación.");
  log("  Con ATTRACTOR_* definidos, la simulación compara contra la plataforma.\n");
  for (const t of spec.tools || []) log(`  → Acción de datos "${t.name}" (${t.method} ${t.url})`);
  log(`  → Base de conocimiento: ${spec.knowledge_base ? describeKb(spec.knowledge_base) : "ninguna"}`);
  for (const t of spec.data_tables || []) {
    if (t.code) { log(`  → Tabla de datos existente ${t.code}: enlazar`); continue; }
    const { columns, rows } = loadTable(t, specDir);
    log(`  → Tabla de datos "${t.name}" desde ${t.csv}: ${columns.length} columnas, ${rows.length} filas`);
    for (const c of columns) log(`      · ${c.key} (${c.type}${c.is_key ? ", búsqueda exacta" : ""}) ← «${c.label}»`);
  }
  log(`  → Prompt "${spec.name}" — objetivo: ${spec.objective}`);
  if (MEMORY) log(`  → Memoria: ${describeMemorySpec()}`);
  if (SKILLS) log(`  → Skills: ${SKILLS.length ? SKILLS.map((x) => x.skill).join(", ") : "ninguno (quita los que tenga)"} (el catálogo se revisa con credenciales)`);
  if (FLOW) log(`  → Lienzo ${spec.flow}: ${FLOW.nodes.length} nodos, ${(FLOW.edges || []).length} aristas (los especialistas se revisan con credenciales)`);
  log(`  → Configuración con el modelo ${JSON.stringify(spec.model || "(primer proveedor)")}`);
  log(`  → Agente "${spec.name}"${spec.channel ? ` desplegado en el canal ${spec.channel}` : ""}`);
  for (const n of INTEGRATIONS.notes) log(`  → Integración ${n}`);
  if (flags.voice || spec.testing?.voice?.enabled) log("  → Pruebas por voz con Piper");
  log(`  → ${spec.publish === false ? "Sin publicar" : "Publicar"}`);
  log(`  → Pruebas: ${TESTS.length} (${TESTS.filter((t) => t.expect).length} con expectativa)`);
}

main().catch((err) => fail(err.message));

// ---------------------------------------------------------------- Validación

// Valida lo mismo que agent-spec.schema.json, sin dependencias.
function validateSpec(s) {
  const errors = [];
  const allowed = new Set([
    "$schema", "name", "description", "objective", "instructions", "tone", "language", "constraints",
    "initial_message", "scope_guard", "conversation_close_minutes", "max_tokens", "model",
    "temperature", "timezone", "knowledge_base", "data_tables", "tools", "integrations", "channel", "publish", "http_trigger",
    "tests", "test_messages", "testing", "flow", "memory", "skills",
    "humanized_chat", "hide_ids_from_ai", "trace_enabled", "knowledge_graph", "callbacks", "channel_handoff", "idle_followup",
  ]);
  for (const k of Object.keys(s)) if (!allowed.has(k)) errors.push(`campo desconocido: ${k}`);

  if (!s.name || String(s.name).trim().length < 3) errors.push("name es obligatorio (mínimo 3 caracteres)");
  if (!s.objective || !String(s.objective).trim()) errors.push("objective es obligatorio");
  if (s.temperature !== undefined && !(s.temperature >= 0 && s.temperature <= 1)) {
    errors.push("temperature va de 0 a 1");
  }
  if (s.channel !== undefined && !isUuid(s.channel)) errors.push("channel debe ser un uuid");
  if (s.flow !== undefined) {
    if (typeof s.flow !== "string" || !/\.json$/i.test(s.flow)) errors.push("flow es la ruta a un .json con el lienzo (attractor flow get <agente> > lienzo.json)");
    else if (!existsSync(resolve(specDir, s.flow))) errors.push(`no existe el archivo ${s.flow}`);
  }

  const kb = s.knowledge_base;
  if (kb && !kb.code && (!kb.name || kb.name.trim().length < 2)) {
    errors.push("knowledge_base.name es obligatorio (o usa knowledge_base.code de una existente)");
  }
  for (const f of kb?.files || []) {
    if (!/\.(pdf|docx|txt|md|html?)$/i.test(f)) errors.push(`tipo no soportado: ${f} (pdf, docx, txt, md, html)`);
    else if (!existsSync(resolve(specDir, f))) errors.push(`no existe el archivo ${f}`);
  }

  const names = new Set();
  for (const [i, t] of (s.tools || []).entries()) {
    const at = `tools[${i}]${t?.name ? ` (${t.name})` : ""}`;
    if (!/^[a-z][a-z0-9_]{2,63}$/.test(t?.name || "")) errors.push(`${at}: name en snake_case, p. ej. consultar_pedido`);
    if (names.has(t?.name)) errors.push(`${at}: nombre repetido`);
    names.add(t?.name);
    if (!t?.description || t.description.length < 10) errors.push(`${at}: description debe decir cuándo usarla`);
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(t?.method)) errors.push(`${at}: method inválido`);
    if (!/^https?:\/\//.test(t?.url || "")) errors.push(`${at}: url debe empezar por http(s)://`);
    if (t?.auth_profile !== undefined && !isUuid(t.auth_profile)) errors.push(`${at}: auth_profile debe ser un uuid`);
    for (const f of [...(t?.input || []), ...(t?.output || [])]) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(f?.name || "")) errors.push(`${at}: campo con nombre inválido "${f?.name}"`);
    }
  }

  errors.push(...validateIntegrationsSpec(s.integrations));
  errors.push(...validateMemorySpec(s.memory));
  for (const k of ["humanized_chat", "hide_ids_from_ai", "trace_enabled"]) {
    if (s[k] !== undefined && typeof s[k] !== "boolean") errors.push(`${k} es true o false`);
  }
  if (s.knowledge_graph !== undefined) {
    const kg = s.knowledge_graph;
    if (!isPlainObject(kg) || Object.keys(kg).some((k) => !["enabled", "context"].includes(k)) || Object.values(kg).some((v) => typeof v !== "boolean")) {
      errors.push("knowledge_graph: { enabled: true|false, context: true|false }");
    }
  }
  for (const k of ["callbacks", "channel_handoff"]) {
    if (s[k] !== undefined && (!isPlainObject(s[k]) || typeof s[k].enabled !== "boolean")) errors.push(`${k} es un objeto con enabled: true|false (ver agent-spec.schema.json)`);
  }
  const f = s.idle_followup;
  if (f !== undefined) {
    if (!isPlainObject(f)) errors.push("idle_followup debe ser un objeto { enabled, hours, message }");
    else {
      for (const k of Object.keys(f)) if (!["enabled", "hours", "message"].includes(k)) errors.push(`idle_followup.${k}: campo desconocido`);
      if (f.enabled !== undefined && typeof f.enabled !== "boolean") errors.push("idle_followup.enabled es true o false");
      if (f.hours !== undefined && !(Number.isInteger(f.hours) && f.hours >= 1 && f.hours <= 168)) errors.push("idle_followup.hours: entero de 1 a 168");
      if (f.message !== undefined && typeof f.message !== "string") errors.push("idle_followup.message es texto");
      if (f.enabled && !String(f.message ?? "").trim()) errors.push("idle_followup.message: escribe el mensaje de seguimiento");
    }
  }
  errors.push(...validateDataTablesSpec(s.data_tables, { exists: (f) => existsSync(resolve(specDir, f)) }));
  errors.push(...validateSkillsSpec(s.skills));

  for (const [i, t] of (s.tests || []).entries()) {
    if (!t?.message) errors.push(`tests[${i}]: falta message`);
    if (t?.expect?.matches) {
      try { new RegExp(t.expect.matches); } catch { errors.push(`tests[${i}]: matches no es una regex válida`); }
    }
    for (const key of ["called_tool", "not_called_tool"]) {
      for (const name of [].concat(t?.expect?.[key] ?? [])) {
        if (typeof name !== "string" || !name) errors.push(`tests[${i}]: ${key} es el nombre de una herramienta (o una lista)`);
      }
    }
    if (t?.new_conversation !== undefined && typeof t.new_conversation !== "boolean") errors.push(`tests[${i}]: new_conversation es true o false`);
    if (t?.pass_threshold !== undefined && !(Number(t.pass_threshold) > 0)) errors.push(`tests[${i}]: pass_threshold es una fracción (0.67) o un número de corridas (2)`);
  }
  const testing = s.testing;
  if (testing !== undefined) {
    if (!testing || typeof testing !== "object") errors.push("testing debe ser un objeto");
    else {
      for (const k of Object.keys(testing)) if (!["runs", "pass_threshold", "voice", "show_tools", "show_tokens", "reset_tables", "via"].includes(k)) errors.push(`testing.${k}: campo desconocido`);
      const v = testing.voice;
      if (v !== undefined) {
        const keys = ["enabled", "piper_url", "voice", "speed", "stt_url_env", "language", "out_dir", "strict"];
        if (!v || typeof v !== "object") errors.push("testing.voice debe ser un objeto");
        else {
          for (const k of Object.keys(v)) if (!keys.includes(k)) errors.push(`testing.voice.${k}: campo desconocido`);
          if (v.piper_url !== undefined && !/^https?:\/\//.test(v.piper_url)) errors.push("testing.voice.piper_url debe empezar por http(s)://");
          if (v.speed !== undefined && !(v.speed > 0 && v.speed <= 3)) errors.push("testing.voice.speed va de 0 a 3");
          if (v.stt_url_env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.stt_url_env)) errors.push("testing.voice.stt_url_env es el nombre de una variable de entorno");
        }
      }
      if (testing.via !== undefined && (typeof testing.via !== "string" || !testing.via.trim())) errors.push("testing.via es el nombre del agente raíz cuyo lienzo usa a este especialista");
      if (typeof testing.via === "string" && testing.via.trim() === s.name) errors.push("testing.via no puede ser el mismo agente");
      errors.push(...validateResetTables(testing.reset_tables, { exists: (f) => existsSync(resolve(specDir, f)) }));
      if (testing.show_tools !== undefined && typeof testing.show_tools !== "boolean") errors.push("testing.show_tools es true o false");
      if (testing.runs !== undefined && !(Number.isInteger(testing.runs) && testing.runs >= 1 && testing.runs <= 10)) errors.push("testing.runs es un entero de 1 a 10");
      if (testing.pass_threshold !== undefined && !(Number(testing.pass_threshold) > 0)) errors.push("testing.pass_threshold es una fracción (0.67) o un número de corridas (2)");
    }
  }

  if (errors.length) fail(`La spec no es válida:\n  - ${errors.join("\n  - ")}`);
}

function normalizeTests(s) {
  const tests = (s.tests || []).map((t) => ({
    message: t.message, expect: t.expect, new_conversation: t.new_conversation, pass_threshold: t.pass_threshold,
  }));
  for (const m of s.test_messages || []) tests.push({ message: m });
  return tests;
}

// ---------------------------------------------------------------- Utilidades

// El lienzo se guarda con la fecha del cambio (el panel también la actualiza).
let stamped = null;
function stampFlow(flow) {
  stamped ??= { ...flow, updatedAt: new Date().toISOString() };
  return stamped;
}

function normFields(list) {
  return (Array.isArray(list) ? list : []).map((f) => ({
    name: f.name, type: f.type || "string", required: Boolean(f.required), description: f.description || "",
  }));
}

function findCode(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.code === "string") return obj.code;
  if (typeof obj.kd_code === "string") return obj.kd_code;
  for (const v of Object.values(obj)) {
    const c = findCode(v);
    if (c) return c;
  }
  return null;
}

function splitText(text, max = 1500) {
  const paragraphs = String(text).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const p of paragraphs) {
    if (current && (current.length + p.length + 2) > max) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${p}` : p;
  }
  if (current) chunks.push(current);
  return chunks;
}

function hasContent(kb) {
  return Boolean(kb.files?.length || kb.texts?.length || kb.articles?.length);
}

function describeKb(kb) {
  if (kb.code) return `existente ${kb.code}`;
  return `"${kb.name}" (${kb.files?.length ?? 0} archivos, ${kb.texts?.length ?? 0} textos, ` +
    `${kb.articles?.length ?? 0} artículos)`;
}

function fold(s) {
  return String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function eq(a, b) {
  return fold(a).trim() === fold(b).trim();
}

function isUuid(v) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v));
}

function loadDotEnv(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function log(msg) {
  console.log(msg);
}

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}
