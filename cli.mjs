#!/usr/bin/env node
// CLI de Attractor para crear y mantener agentes desde una spec.
//
// Instalación (una vez, desde esta carpeta):   npm install -g .
//
//   attractor login [--profile <nombre>] [--url <base>] [--client-id <id>]
//   attractor profiles                 Lista los perfiles guardados
//   attractor use <perfil>             Cambia el perfil por defecto
//   attractor whoami [--profile p]     Comprueba la conexión
//   attractor logout [<perfil>]        Borra un perfil
//   attractor apply <spec.json> [--dry-run] [--test-only] [--runs N] [--tokens] [--voice] [--profile p]
//   attractor doctor <spec.json> [--profile p]   Revisa la spec contra la plataforma, sin cambiar nada
//   attractor init [carpeta]           Crea spec.json de ejemplo
//   attractor list [--workspace w] [--search t] [--json] [--profile p]   Lista todos los agentes
//   attractor channels [--search t] [--json] [--profile p]   Lista los canales con su uuid (para `channel`)
//   attractor flow get <agente> [--out lienzo.json]          Lienzo del agente (answers.flowData)
//   attractor flow check <lienzo.json> [<agente>]            Valida el lienzo y los allowedTools de cada subflow
//   attractor flow apply <lienzo.json> [<agente>] [--dry-run] [--no-publish] [--force] [--refresh-agents]
//   attractor chat <agente> [--user id] [--message m] [--tools] [--trace] [--tokens]   Conversa por turnos por el disparador
//   attractor logs <agente> [--since 30m|2h|ISO] [--tool t] [--errors] [--limit N] [--json] [--solo-raiz]
//   attractor trace <conversación> [--json] [--errors]       Traza de una conversación (por qué falló un trabajador)
//   attractor errors [<agente>] [--since 7d|ISO] [--json] [--solo-raiz]   Dónde se equivoca: turnos, herramientas, ruteo, voz, flujos
//   attractor trigger <agente> [status|off]                  Estado del disparador HTTP, o apagarlo
//   attractor memory <agente> [status|on|off] [--especialistas] [--dry-run]   Memoria del cliente (solo el perfil)
//
// Sin dependencias: Node 18+.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import {
  CONFIG_FILE, loadConfig, saveConfig, resolveProfile, fetchToken, fetchWorkspaces, normalizeBaseUrl,
  applyProfileToEnv,
} from "./profiles.mjs";
import { PUBLISH_DELAY_NOTICE, listChannels, readAgent } from "./lib/api.mjs";
import {
  cleanFlow, describeRouteSync, diffFlow, flowOf, orchestrates, refreshAgentCopies, sameFlow, saveFlow, specialistCodes, syncRouterTargets, toolReader, validateFlow,
} from "./lib/flow.mjs";
import { connectClient, disableTrigger, ensureTrigger, findAgent } from "./lib/session.mjs";
import { applyMemory, describeCustomerMemory } from "./lib/memory.mjs";
import { TECHNICAL_FAILURE_RE, eventsSince, fetchTrace, formatTraceEvent, isFailure } from "./lib/trace.mjs";
import { describeHandoff, triggerTurn } from "./lib/trigger.mjs";
import { fetchToolLogs, formatToolLog, parseSince } from "./lib/toollogs.mjs";
import { formatUsage, formatUsageTotal, usageTotals } from "./lib/usage.mjs";
import { fetchAgentErrors, formatAgentErrors, problemCount } from "./lib/agenterrors.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_URL = "https://attractoragents.com";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return undefined;
  const a = rest[i];
  return a.includes("=") ? a.slice(a.indexOf("=") + 1) : rest[i + 1];
};
const VALUE_FLAGS = /^--(profile|url|client-id|search|workspace|runs|out|user|message|since|limit|tool)$/;
const positional = () => rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && VALUE_FLAGS.test(rest[i - 1])));

const commands = { login, profiles, use, whoami, logout, apply, doctor, init, list, agents: list, channels, flow, chat, logs, errors, trace, trigger, memory, help };
const run = commands[cmd] || help;
run().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exit(1);
});

// ---------------------------------------------------------------- Comandos

async function login() {
  const cfg = loadConfig();
  const interactive = process.stdin.isTTY;
  if (!interactive && !process.env.ATTRACTOR_CLIENT_SECRET) {
    throw new Error("Sin consola interactiva: pasa --client-id y el secret en ATTRACTOR_CLIENT_SECRET.");
  }

  console.log("Conectar con Attractor (Administración → Usuarios y permisos → Aplicaciones API)\n");
  const baseUrl = normalizeBaseUrl(
    flag("url") || (interactive ? await ask(`URL de la plataforma [${DEFAULT_URL}]: `) : "") || DEFAULT_URL);
  console.log(`  · Plataforma: ${baseUrl}`);
  const clientId = (flag("client-id") || await ask("Client ID (atr_…): ")).trim();
  const clientSecret = (process.env.ATTRACTOR_CLIENT_SECRET || await askHidden("Client secret (atrs_…): ")).trim();
  if (!clientId || !clientSecret) throw new Error("Client ID y secret son obligatorios.");

  process.stdout.write("\nValidando… ");
  const { token, organization } = await fetchToken(baseUrl, clientId, clientSecret);
  console.log("ok");

  // El workspace es opcional: sin elegir, cada comando usa el por defecto de la organización.
  let workspace = null;
  if (interactive) {
    let list = [];
    try {
      list = await fetchWorkspaces(baseUrl, token, organization);
    } catch {
      /* sin permiso para listar: se usa el por defecto */
    }
    if (list.length > 1) {
      console.log("\nWorkspaces:");
      list.forEach((w, i) => console.log(`  ${i + 1}. ${w.name}${w.is_default ? "  (por defecto)" : ""}`));
      const answer = (await ask("Fijar uno (opcional) [Enter = el por defecto]: ")).trim();
      if (answer) {
        workspace = list[Number(answer) - 1];
        if (!workspace) throw new Error("Opción inválida.");
      }
    }
  }

  const suggested = slug(flag("profile") || workspace?.name || new URL(baseUrl).hostname.split(".")[0] || "default");
  const name = slug(flag("profile") || (interactive ? (await ask(`\nNombre del perfil [${suggested}]: `)).trim() : "") || suggested);
  if (cfg.profiles[name] && interactive && !flag("profile")) {
    const yes = (await ask(`Ya existe "${name}". ¿Reemplazarlo? [s/N]: `)).trim().toLowerCase();
    if (yes !== "s" && yes !== "si" && yes !== "sí") return console.log("Cancelado.");
  }

  cfg.profiles[name] = {
    base_url: baseUrl,
    client_id: clientId,
    client_secret: clientSecret,
    organization,
    workspace: workspace?.code ?? null,
    workspace_name: workspace?.name ?? null,
    created_at: new Date().toISOString(),
  };
  if (!cfg.default || Object.keys(cfg.profiles).length === 1) cfg.default = name;
  saveConfig(cfg);

  console.log(`\n✓ Perfil "${name}" guardado${cfg.default === name ? " (por defecto)" : ""} en ${CONFIG_FILE}`);
  if (cfg.default !== name) console.log(`  Para usarlo por defecto: attractor use ${name}`);
  console.log("  Siguiente: attractor init  →  edita spec.json  →  attractor apply spec.json --dry-run");
}

async function profiles() {
  const cfg = loadConfig();
  const names = Object.keys(cfg.profiles);
  if (!names.length) return console.log("No hay perfiles. Crea uno con: attractor login");
  for (const n of names) {
    const p = cfg.profiles[n];
    const mark = n === cfg.default ? "*" : " ";
    console.log(`${mark} ${n.padEnd(20)} ${p.base_url}  ${p.client_id}  workspace: ${p.workspace_name || "(por defecto)"}`);
  }
  console.log("\n* = por defecto. Cambia con: attractor use <perfil>");
}

async function use() {
  const [name] = positional();
  if (!name) throw new Error("Uso: attractor use <perfil>");
  const cfg = loadConfig();
  if (!cfg.profiles[name]) throw new Error(`No existe el perfil "${name}".`);
  cfg.default = name;
  saveConfig(cfg);
  console.log(`✓ Perfil por defecto: ${name}`);
}

async function whoami() {
  const p = resolveProfile(flag("profile"));
  if (!p) throw new Error("No hay perfiles. Crea uno con: attractor login");
  const { token, organization, expiresIn } = await fetchToken(p.base_url, p.client_id, p.client_secret);
  let ws = p.workspace_name || "(por defecto)";
  try {
    const list = await fetchWorkspaces(p.base_url, token, organization);
    const found = list.find((w) => w.code === p.workspace) || list.find((w) => w.is_default);
    if (found) ws = found.name;
  } catch { /* sin permiso de workspaces: se muestra lo guardado */ }
  console.log(`✓ Perfil ${p.name}: conectado a ${p.base_url}`);
  console.log(`  Aplicación: ${p.client_id}`);
  console.log(`  Organización: ${organization}`);
  console.log(`  Workspace: ${ws}`);
  if (expiresIn) console.log(`  Token válido por ${Math.round(expiresIn / 60)} min`);
}

async function logout() {
  const cfg = loadConfig();
  const [name = cfg.default] = positional();
  if (!name || !cfg.profiles[name]) throw new Error(`No existe el perfil "${name ?? ""}".`);
  delete cfg.profiles[name];
  if (cfg.default === name) cfg.default = Object.keys(cfg.profiles)[0] ?? null;
  saveConfig(cfg);
  console.log(`✓ Perfil "${name}" borrado.`);
  console.log("  El secret sigue activo en Attractor: regenéralo o borra la aplicación API si ya no se usa.");
}

async function apply() {
  if (!positional().length) throw new Error("Uso: attractor apply <spec.json> [--dry-run] [--test-only] [--runs N] [--voice] [--profile p]");
  const child = spawn(process.execPath, [join(HERE, "apply-agent.mjs"), ...rest], { stdio: "inherit" });
  child.on("close", (code) => process.exit(code ?? 1));
}

async function doctor() {
  if (!positional().length) throw new Error("Uso: attractor doctor <spec.json> [--profile p]");
  const child = spawn(process.execPath, [join(HERE, "doctor.mjs"), ...rest], { stdio: "inherit" });
  child.on("close", (code) => process.exit(code ?? 1));
}

// Credenciales con la misma prioridad que apply: --profile, variables ATTRACTOR_*, perfil por defecto.
async function connect() {
  applyProfileToEnv(flag("profile"));
  const baseUrl = normalizeBaseUrl(process.env.ATTRACTOR_BASE_URL || "");
  const clientId = process.env.ATTRACTOR_CLIENT_ID;
  const clientSecret = process.env.ATTRACTOR_CLIENT_SECRET;
  if (!baseUrl || !clientId || !clientSecret) throw new Error("No hay credenciales. Conéctate con: attractor login");
  const { token, organization } = await fetchToken(baseUrl, clientId, clientSecret);
  const workspaces = await fetchWorkspaces(baseUrl, token, organization);
  if (!workspaces.length) throw new Error("La organización no tiene workspaces.");

  const api = async (path, workspaceCode) => {
    const res = await fetch(`${baseUrl}/api${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Workspace-Code": workspaceCode },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.success === false) {
      const err = new Error(`GET /api${path} → ${res.status}: ${body.error?.message || body.error || ""}`);
      err.status = res.status;
      throw err;
    }
    return body.data ?? body;
  };
  return { baseUrl, workspaces, api };
}

const fold = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();

// Todos los agentes de la organización, recorriendo cada workspace. --workspace limita a uno.
async function list() {
  const { baseUrl, workspaces, api } = await connect();
  const search = flag("search");
  const only = flag("workspace");
  const targets = only
    ? workspaces.filter((w) => w.code === only || fold(w.name) === fold(only))
    : workspaces;
  if (!targets.length) {
    throw new Error(`No existe el workspace "${only}". Disponibles: ${workspaces.map((w) => w.name).join(", ")}`);
  }

  const rows = [];
  for (const ws of targets) {
    const seen = [];
    for (let page = 1; page <= 50; page++) {
      const q = `page=${page}&limit=100${search ? `&search=${encodeURIComponent(search)}` : ""}`;
      const data = await api(`/service?${q}`, ws.code);
      const batch = data.services || data.items || [];
      seen.push(...batch);
      const total = Number(data.total ?? seen.length);
      if (!batch.length || seen.length >= total) break;
    }
    for (const s of seen) {
      rows.push({
        workspace: ws.name,
        name: s.name,
        code: s.code,
        published: s.publishedVersion ?? null,
        channels: (s.channels?.length ? s.channels : s.channel ? [s.channel] : [])
          .map((c) => c?.name || c?.provider || c?.code || c).filter(Boolean),
      });
    }
  }
  rows.sort((a, b) => a.workspace.localeCompare(b.workspace, "es") || String(a.name).localeCompare(String(b.name), "es"));

  if (rest.includes("--json")) return console.log(JSON.stringify(rows, null, 2));

  const scope = only ? `workspace ${targets[0].name}` : `${targets.length} workspace(s)`;
  console.log(`${rows.length} agente(s) en ${scope}${search ? ` que coinciden con «${search}»` : ""}`);
  if (!rows.length) return console.log("\nNo hay agentes. Crea uno con: attractor init  →  attractor apply spec.json");
  const w = Math.min(40, Math.max(6, ...rows.map((r) => String(r.name).length)));
  let current = null;
  for (const r of rows) {
    if (r.workspace !== current) {
      current = r.workspace;
      const count = rows.filter((x) => x.workspace === current).length;
      console.log(`\n${current} (${count})`);
      console.log(`  ${"Nombre".padEnd(w)}  ${"Publicado".padEnd(9)}  ${"Código".padEnd(36)}  Canales`);
    }
    const pub = r.published == null ? "no" : `v${r.published}`;
    const name = String(r.name).length > w ? String(r.name).slice(0, w - 1) + "…" : String(r.name);
    console.log(`  ${name.padEnd(w)}  ${pub.padEnd(9)}  ${String(r.code).padEnd(36)}  ${r.channels.join(", ") || "—"}`);
  }
  const empty = targets.filter((ws) => !rows.some((r) => r.workspace === ws.name)).map((ws) => ws.name);
  if (empty.length && !search) console.log(`\nSin agentes: ${empty.join(", ")}`);
  console.log(`\nAbrir uno: ${baseUrl}/agents/<código>/playground`);
}

// Canales activos con su uuid, para copiarlo en `channel` de la spec.
async function channels() {
  const { workspaces, api } = await connect();
  const ws = workspaces.find((w) => w.is_default) || workspaces[0];
  const search = flag("search");
  const rows = await listChannels((_method, path) => api(path, ws.code), { search });
  rows.sort((a, b) => String(a.provider).localeCompare(String(b.provider)) || String(a.name).localeCompare(String(b.name), "es"));

  if (rest.includes("--json")) return console.log(JSON.stringify(rows, null, 2));

  console.log(`${rows.length} canal(es)${search ? ` que coinciden con «${search}»` : ""}`);
  if (!rows.length) return console.log("\nNo hay canales. Conecta uno desde el panel (Canales) y vuelve a listar.");
  const w = Math.min(40, Math.max(6, ...rows.map((r) => String(r.name ?? "—").length)));
  console.log(`\n  ${"Nombre".padEnd(w)}  ${"Proveedor".padEnd(10)}  ${"Tipo".padEnd(8)}  uuid`);
  for (const r of rows) {
    const name = String(r.name ?? "—");
    const shown = name.length > w ? name.slice(0, w - 1) + "…" : name;
    console.log(`  ${shown.padEnd(w)}  ${String(r.provider ?? "—").padEnd(10)}  ${String(r.type ?? "—").padEnd(8)}  ${r.code}`);
  }
  console.log('\nEn la spec: "channel": "<uuid>"');
}

// ---------------------------------------------------------------- Lienzo, chat y registros

async function session() {
  applyProfileToEnv(flag("profile"));
  return connectClient({ normalizeBaseUrl, workspace: flag("workspace") });
}

const err = (...a) => console.error(...a); // avisos a stderr: `flow get > lienzo.json` queda limpio

// attractor flow get|check|apply
async function flow() {
  const [sub, ...args] = positional();
  if (sub === "get") return flowGet(args[0]);
  if (sub === "check") return flowCheck(args[0], args[1]);
  if (sub === "apply") return flowApply(args[0], args[1]);
  throw new Error("Uso: attractor flow get <agente> [--out lienzo.json] | flow check <lienzo.json> [<agente>] | flow apply <lienzo.json> [<agente>] [--dry-run] [--no-publish] [--force] [--refresh-agents]");
}

async function flowGet(agentName) {
  if (!agentName) throw new Error("Uso: attractor flow get <agente> [--out lienzo.json]");
  const { api } = await session();
  const service = await findAgent(api, agentName);
  const { prompt } = await readAgent(api, service.code);
  const f = flowOf(prompt);
  if (!f) throw new Error(`«${service.name}» no tiene lienzo.`);
  const a = prompt.answers;
  if (a.flowData && a.flow_data && !sameFlow(a.flowData, a.flow_data)) {
    err("⚠ flowData y flow_data son distintos en el agente; se exporta flowData (flow apply los iguala).");
  }
  // `agent` permite `flow apply lienzo.json` sin repetir el nombre; no se guarda en el agente.
  const out = JSON.stringify({ agent: service.name, ...f }, null, 2) + "\n";
  const file = flag("out");
  if (file) {
    writeFileSync(file, out);
    err(`✓ ${file}: ${f.nodes?.length ?? 0} nodos, ${f.edges?.length ?? 0} aristas (${service.name})`);
  } else {
    process.stdout.write(out);
  }
}

function readFlowFile(file) {
  if (!file) throw new Error("Falta el archivo del lienzo (attractor flow get <agente> > lienzo.json).");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return { raw, flow: cleanFlow(raw) };
}

function report(check) {
  for (const sf of check.subflows) {
    const mark = sf.missing.length ? "✗" : "✓";
    console.log(`${mark} subflow «${sf.label}» → ${sf.agent}`);
    console.log(`    allowedTools: ${sf.allowed.join(", ") || "(ninguna)"}`);
    console.log(`    disponibles:  ${sf.available.map((t) => (sf.unverified?.includes(t) ? `${t} (sin verificar)` : t)).join(", ") || "(ninguna)"}`);
  }
  for (const w of check.warnings) console.log(`⚠ ${w}`);
  if (rest.includes("--verbose")) for (const i of check.infos) console.log(`· ${i}`);
  for (const e of check.errors) console.log(`✗ ${e}`);
  console.log(`(estructura revisada por ${check.source === "plataforma" ? "la plataforma, POST /api/prompt/flows/validate" : "la CLI: la validación de la plataforma no respondió"}; herramientas por especialista, por la CLI)`);
}

async function flowCheck(file, agentName) {
  const { raw, flow: f } = readFlowFile(file);
  const { api, workspace } = await session();
  const name = agentName || raw.agent;
  const service = name ? await findAgent(api, name) : null;
  const check = await validateFlow(api, f, { rootCode: service?.code, workspace: workspace?.code });
  report(check);
  if (service) {
    const { prompt } = await readAgent(api, service.code);
    const changes = diffFlow(flowOf(prompt), f);
    console.log(changes.length ? `\nFrente a «${service.name}»:\n  ${changes.join("\n  ")}` : `\nIgual al lienzo de «${service.name}».`);
  }
  console.log(check.errors.length ? `\n✗ ${check.errors.length} error(es) en el lienzo` : "\n✓ Lienzo válido");
  if (check.errors.length) process.exit(1);
}

async function flowApply(file, agentName) {
  const { raw, flow: original } = readFlowFile(file);
  const name = agentName || raw.agent;
  if (!name) throw new Error("¿A qué agente? Pásalo como argumento o deja el campo \"agent\" que pone flow get.");
  const dry = rest.includes("--dry-run");
  const { api, workspace } = await session();
  const service = await findAgent(api, name);
  console.log(`· Agente: ${service.name} (${service.code})`);

  // Una sola lectura por especialista (y de las tablas) para revisar y para refrescar las copias.
  const readTools = toolReader(api, { workspace: workspace?.code });
  let f = original;
  let local = false; // ¿hay que reescribir el archivo?
  // El router decide con routes[].targetNodeId: se toma de la arista que se ve en el editor.
  const sync = syncRouterTargets(f);
  if (sync.changes.length) {
    f = sync.flow;
    local = true;
    console.log(`· Rutas sincronizadas con sus aristas:\n    ${sync.changes.map(describeRouteSync).join("\n    ")}`);
  }
  if (rest.includes("--refresh-agents")) {
    const r = await refreshAgentCopies(f, readTools);
    f = r.flow;
    local ||= r.refreshed.length > 0;
    console.log(r.refreshed.length
      ? `· Instrucciones copiadas de su especialista (node.agent.instructions):\n    ${r.refreshed.join("\n    ")}`
      : "· Las copias de instrucciones de los subflujos ya coinciden con sus especialistas");
  }
  // El archivo local también: si no, el próximo flow apply devolvería lo viejo.
  if (local && !dry) {
    writeFileSync(file, JSON.stringify(raw.agent ? { agent: raw.agent, ...f } : f, null, 2) + "\n");
    console.log(`· ${file} actualizado`);
  }

  const check = await validateFlow(api, f, { rootCode: service.code, readTools });
  report(check);
  if (check.errors.length) {
    if (!rest.includes("--force")) throw new Error(`El lienzo tiene ${check.errors.length} error(es); corrígelos (o --force para aplicarlo igual).`);
    console.log("⚠ --force: se aplica con errores");
  }

  const { prompt, promptCode } = await readAgent(api, service.code);
  if (!promptCode) throw new Error("La configuración del agente no tiene prompt.");
  const a = prompt.answers || {};
  const changes = diffFlow(flowOf(prompt), f);
  const unequal = a.flowData && a.flow_data && !sameFlow(a.flowData, a.flow_data);
  if (!changes.length && !unequal && a.flowData && a.flow_data) return console.log("· Lienzo: sin cambios");
  console.log(`· Lienzo: ${changes.length ? `${changes.length} cambio(s)` : "igualar flowData y flow_data"}`);
  for (const c of changes) console.log(`    ${c}`);
  // La orquestación no depende de design_mode: se activa si hay algún router o subflow.
  if (!orchestrates(f)) console.log("⚠ El lienzo no tiene nodos router ni subflow: la plataforma no orquesta con él.");
  if (dry) return console.log("\nSimulación (--dry-run): no se escribió nada.");

  const out = await saveFlow(api, promptCode, f, { log: console.log });
  console.log(`✓ Lienzo guardado (flowData y flow_data)${out.recovered ? " — la API respondió error pero quedó guardado" : ""}`);
  if (rest.includes("--no-publish")) return console.log("· Sin publicar (--no-publish): el disparador y los canales siguen con la versión publicada.");
  const pub = await api("POST", `/service/${service.code}/publish`, { json: {} });
  console.log(`✓ Publicado${pub?.version != null ? ` (versión ${pub.version})` : ""}`);
  console.log(PUBLISH_DELAY_NOTICE);
}

// attractor chat <agente>: un turno por línea, misma conversación (mismo user_id).
async function chat() {
  const [name] = positional();
  if (!name) throw new Error("Uso: attractor chat <agente> [--user id] [--message m] [--tools] [--trace] [--tokens]");
  const { api, base } = await session();
  const service = await findAgent(api, name);
  const showTools = rest.includes("--tools");
  const showTrace = rest.includes("--trace");
  const showTokens = rest.includes("--tokens");
  const usage = usageTotals();
  let traceDenied = false;
  const { codes, names } = showTools ? await withSpecialists(api, service) : { codes: [service.code], names: new Map() };
  const newUser = () => `chat-${randomBytes(4).toString("hex")}`;
  let userId = flag("user") || newUser();
  const { token, restore } = await ensureTrigger(api, service, {
    newToken: () => randomBytes(24).toString("hex"), log: (m) => err(m),
  });

  let restored = false;
  const done = async () => {
    if (restored) return;
    restored = true;
    await restore().catch((e) => err(`⚠ No se pudo restaurar el disparador: ${e.message}`));
  };
  process.on("SIGINT", () => { done().finally(() => process.exit(130)); });

  const turn = async (message) => {
    const r = await triggerTurn({ base, serviceCode: service.code, token, message, userId });
    const meta = [`status: ${r.status ?? "—"}`, describeHandoff(r.handoff) && `handoff: ${describeHandoff(r.handoff)}`, r.conversationId && `conv: ${r.conversationId}`].filter(Boolean);
    console.log(`  [${meta.join(" · ")}]`);
    console.log(r.reply != null ? `${service.name}: ${r.reply}` : `✗ ${r.error}`);
    if (showTokens) {
      usage.add(r.usage);
      console.log(`  tokens: ${formatUsage(r.usage)}`);
    }
    if (showTools) {
      // Los registros llegan con retraso. Se buscan en el raíz y en sus especialistas.
      await new Promise((ok) => setTimeout(ok, 2000));
      const rows = await fetchToolLogs(api, { serviceCodes: codes, since: r.startedAt, limit: 50 })
        .catch((e) => { console.log(`  (registros: ${e.message})`); return null; });
      if (rows) {
        const mine = rows.filter((x) => !r.conversationId || !x.conversationId || x.conversationId === r.conversationId);
        if (!mine.length) console.log("  herramientas: ninguna");
        for (const x of mine) console.log("  " + formatToolLog(x, { agent: names.get(x.serviceCode) }).replace(/\n/g, "\n  "));
      }
    }
    // Traza del turno: con --trace siempre; sin él, solo los fallos cuando la respuesta es la
    // genérica de error («Tuve un problema técnico…»).
    const failedTurn = r.status === "error" || TECHNICAL_FAILURE_RE.test(r.reply ?? "");
    if (r.conversationId && !traceDenied && (showTrace || failedTurn)) {
      if (!showTools) await new Promise((ok) => setTimeout(ok, 1500)); // los eventos llegan con retraso
      try {
        const events = eventsSince(await fetchTrace(api, r.conversationId), r.startedAt);
        const shown = showTrace ? events : events.filter(isFailure);
        if (showTrace && !shown.length) console.log("  traza: sin eventos");
        if (!showTrace && shown.length) console.log("  por qué falló:");
        for (const e of shown) console.log("  " + formatTraceEvent(e, { width: (process.stdout.columns || 160) - 6 }).replace(/\n/g, "\n  "));
        if (!showTrace && !shown.length) console.log(`  (la traza no trae el motivo; prueba attractor trace ${r.conversationId})`);
      } catch (e) {
        traceDenied = e.status === 403;
        console.log(`  (traza: ${e.message})`);
      }
    }
  };

  try {
    const one = flag("message");
    if (one) return await turn(one);
    console.log(`Conversando con «${service.name}» (versión publicada) · user_id ${userId}`);
    console.log("  /nuevo = conversación nueva · /salir (o Ctrl+D) = terminar\n");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    const prompt = () => process.stdin.isTTY && rl.prompt();
    rl.on("SIGINT", () => rl.close()); // Ctrl+C termina el bucle y restaura el disparador
    rl.setPrompt("Tú: ");
    prompt();
    for await (const line of rl) {
      const msg = line.trim();
      if (msg === "/salir" || msg === "/exit") break;
      if (msg === "/nuevo") { userId = newUser(); console.log(`· Conversación nueva · user_id ${userId}`); prompt(); continue; }
      if (msg) {
        if (!process.stdin.isTTY) console.log(`Tú: ${msg}`);
        await turn(msg);
      }
      prompt();
    }
    rl.close();
    if (showTokens && usage.turns > 1) console.log(`\nTokens de la sesión: ${formatUsageTotal(usage.summary())}`);
  } finally {
    await done();
  }
}

// attractor logs <agente>: registros de herramientas con argumentos, errores y duración.
async function logs() {
  const [name] = positional();
  if (!name) throw new Error("Uso: attractor logs <agente> [--since 30m|2h|1d|ISO] [--tool t] [--errors] [--limit N] [--json]");
  const since = parseSince(flag("since"));
  const limit = Math.min(500, Math.max(1, Number(flag("limit") ?? 100) || 100));
  const { api } = await session();
  const service = await findAgent(api, name);
  // Con lienzo se suman sus especialistas (--solo-raiz para no hacerlo).
  const { codes, names } = rest.includes("--solo-raiz") ? { codes: [service.code], names: new Map() } : await withSpecialists(api, service);
  const tool = flag("tool");
  const rows = await fetchToolLogs(api, { serviceCodes: codes, since, limit, tool, errorsOnly: rest.includes("--errors") });
  if (rest.includes("--json")) return console.log(JSON.stringify(rows.map((r) => ({ ...r, agent: names.get(r.serviceCode) ?? null })), null, 2));

  const scope = codes.length > 1 ? ` y ${codes.length - 1} especialista(s) de su lienzo` : "";
  console.log(`${rows.length} registro(s) de «${service.name}»${scope} desde ${since.replace("T", " ").slice(0, 19)} UTC${tool ? ` · ${tool}` : ""}`);
  for (const r of rows) console.log(formatToolLog(r, { width: process.stdout.columns || 160, agent: codes.length > 1 ? names.get(r.serviceCode) : null }));
  if (!rows.length || rows.length >= limit) console.log("");
  if (rows.length >= limit) console.log("Puede haber más: sube --limit o acota --since.");
  if (!rows.length) {
    console.log("Si este agente es un especialista de un lienzo, lo que hace dentro del lienzo puede quedar con");
    console.log("el agente raíz: consulta también los registros del raíz.");
  }
}

// El agente y, si tiene lienzo, sus especialistas: códigos y nombres para los registros.
async function withSpecialists(api, service) {
  const names = new Map([[service.code, service.name]]);
  const { prompt } = await readAgent(api, service.code).catch(() => ({}));
  for (const n of flowOf(prompt)?.nodes || []) {
    if (n?.subflow?.agentId) names.set(n.subflow.agentId, n.subflow.agentName || n.label || n.subflow.agentId);
  }
  return { codes: [service.code, ...specialistCodes(flowOf(prompt))].filter((c, i, a) => a.indexOf(c) === i), names };
}

// attractor errors [<agente>]: resumen del tablero «Errores del agente» (por defecto 7 días).
async function errors() {
  const [name] = positional();
  const since = parseSince(flag("since") ?? "7d");
  const { api } = await session();
  const width = (process.stdout.columns || 160) - 8;
  const range = `desde ${since.replace("T", " ").slice(0, 16)} UTC`;

  if (!name) {
    const summary = await fetchAgentErrors(api, { since });
    if (rest.includes("--json")) return console.log(JSON.stringify(summary, null, 2));
    const names = new Map();
    const data = await api("GET", "/service?page=1&limit=100").catch(() => ({}));
    for (const s of data.services || data.items || []) names.set(s.code, s.name);
    console.log(`Errores de los agentes de la organización ${range}`);
    for (const l of formatAgentErrors(summary, { width, byAgent: true, nameOf: (c) => names.get(c) ?? c })) console.log(l);
    if (!problemCount(summary) && !summary.missing.length) console.log("Sin problemas registrados en el rango.");
    return;
  }

  const service = await findAgent(api, name);
  // `serviceId` filtra por un agente: con lienzo se consulta también cada especialista.
  const { codes, names } = rest.includes("--solo-raiz") ? { codes: [service.code], names: new Map([[service.code, service.name]]) } : await withSpecialists(api, service);
  const results = [];
  for (const code of codes) results.push({ code, agent: names.get(code) ?? code, ...(await fetchAgentErrors(api, { serviceCode: code, since })) });
  if (rest.includes("--json")) return console.log(JSON.stringify(results, null, 2));

  const scope = codes.length > 1 ? ` y ${codes.length - 1} especialista(s) de su lienzo` : "";
  console.log(`Errores de «${service.name}»${scope} ${range}`);
  for (const r of results) {
    const problems = problemCount(r);
    if (codes.length > 1) console.log(`\n[${r.agent}]${problems || r.missing.length ? "" : " sin problemas registrados"}`);
    if (codes.length > 1 && !problems && !r.missing.length) continue;
    for (const l of formatAgentErrors(r, { width })) console.log(l);
    if (codes.length === 1 && !problems && !r.missing.length) console.log("Sin problemas registrados en el rango.");
  }
  console.log("\nDetalle fila por fila: attractor logs <agente> --errors · attractor trace <conversación> --errors");
}

// attractor trace <conversación>: eventos que el panel muestra en el detalle de la conversación.
async function trace() {
  const [conv] = positional();
  if (!conv) throw new Error("Uso: attractor trace <conversación> [--json] [--errors]  (el id sale en attractor chat como «conv:»)");
  const { api } = await session();
  const all = await fetchTrace(api, conv);
  const events = rest.includes("--errors") ? all.filter(isFailure) : all;
  if (rest.includes("--json")) return console.log(JSON.stringify(events, null, 2));
  const failed = all.filter(isFailure).length;
  console.log(`${all.length} evento(s) en la conversación ${conv}${failed ? ` · ${failed} con fallo` : ""}`);
  for (const e of events) console.log(formatTraceEvent(e, { width: (process.stdout.columns || 160) - 4 }));
  if (!all.length) console.log("Sin eventos: la conversación no existe en este workspace o el agente no orquesta.");
}

// attractor trigger <agente> [status|off]: estado del disparador HTTP, o apagarlo (con relectura).
async function trigger() {
  const [name, action = "status"] = positional();
  if (!name || !["status", "off"].includes(action)) throw new Error("Uso: attractor trigger <agente> [status|off]");
  const { api, base } = await session();
  const service = await findAgent(api, name);
  const show = (t) => {
    const token = t?.token ? `token de ${String(t.token).length} caracteres` : "sin token";
    console.log(`${t?.enabled ? "● encendido" : "○ apagado"} · «${service.name}» · ${t?.response_mode || "sync"} · ${token}`);
    if (t?.enabled) console.log(`  POST ${base}/api/agents/${service.code}/trigger`);
  };
  if (action === "status") return show(service.integrations?.http_trigger);
  const changed = await disableTrigger(api, service);
  if (!changed) return show(service.integrations?.http_trigger);
  // disableTrigger ya releyó (con espera) hasta verlo apagado.
  const fresh = await findAgent(api, service.code);
  show(fresh.integrations?.http_trigger);
}

// attractor memory <agente> [status|on|off]: solo la memoria del CLIENTE, en el perfil del agente
// (GET/PUT /api/service/:code/profile). No toca el prompt ni el lienzo y no hace falta publicar.
// La memoria de la conversación (mensajes recientes) no se toca.
async function memory() {
  const [name, action = "status"] = positional();
  if (!name || !["status", "on", "off"].includes(action)) {
    throw new Error("Uso: attractor memory <agente> [status|on|off] [--especialistas] [--dry-run]");
  }
  const { api } = await session();
  const service = await findAgent(api, name);
  const { codes, names } = rest.includes("--especialistas") ? await withSpecialists(api, service) : { codes: [service.code], names: new Map([[service.code, service.name]]) };
  const dry = rest.includes("--dry-run");
  let failed = 0;
  for (const code of codes) {
    const label = names.get(code) || code;
    try {
      if (action === "status") {
        const p = (await api("GET", `/service/${code}/profile`))?.profile?.memoryPolicy || {};
        const conv = p.conversation?.window != null ? `; conversación: ${p.conversation.enabled === false ? "apagada" : `${p.conversation.window} mensajes`}` : "";
        console.log(`${p.customer?.enabled === false ? "○" : "●"} ${label}: ${describeCustomerMemory(p.customer)}${conv}`);
        continue;
      }
      const changes = await applyMemory(api, code, { customer: { enabled: action === "on" } }, {
        log: () => {},
        mutate: async (desc, write) => (dry ? console.log(`  → ${label}: ${desc}`) : write()),
      });
      if (!changes.length) console.log(`· ${label}: ya estaba ${action === "on" ? "encendida" : "apagada"}`);
      else if (!dry) console.log(`✓ ${label}: memoria del cliente ${action === "on" ? "encendida" : "apagada"} (en vivo, sin publicar)`);
    } catch (e) {
      failed++;
      console.log(`✗ ${label}: ${e.status === 403 ? "sin permiso para leer o guardar el perfil del agente (módulo SERVICE)" : e.message}`);
    }
  }
  if (dry && action !== "status") console.log("\nSimulación (--dry-run): no se escribió nada.");
  if (failed) process.exit(1);
}

async function init() {
  const [dir = "."] = positional();
  const target = resolve(dir);
  mkdirSync(target, { recursive: true });
  const spec = join(target, "spec.json");
  if (existsSync(spec)) throw new Error(`Ya existe ${spec}`);
  copyFileSync(join(HERE, "example-spec.json"), spec);
  copyFileSync(join(HERE, "agent-spec.schema.json"), join(target, "agent-spec.schema.json"));
  console.log(`✓ ${spec}`);
  console.log("  Edítala (el editor autocompleta con agent-spec.schema.json) y luego:");
  console.log("  attractor apply spec.json --dry-run");
}

async function help() {
  console.log(`attractor — crea y mantiene agentes de Attractor desde una spec

  attractor login [--profile <nombre>]      Guarda las credenciales de una aplicación API
  attractor profiles                        Lista los perfiles
  attractor use <perfil>                    Cambia el perfil por defecto
  attractor whoami [--profile p]            Comprueba la conexión
  attractor logout [<perfil>]               Borra un perfil
  attractor list [--workspace w] [--search t] [--json]
                                            Lista todos los agentes de la organización
  attractor channels [--search t] [--json]  Lista los canales con su uuid (campo channel)
  attractor init [carpeta]                  Crea una spec.json de ejemplo
  attractor apply <spec.json> [--dry-run] [--test-only] [--runs N] [--tokens] [--voice] [--profile p]
  attractor doctor <spec.json> [--profile p]
                                            Revisa agente, disparador, acciones (y si sus URLs
                                            responden a tiempo), lienzo, tablas e integraciones
                                            sin cambiar nada
  attractor flow get <agente> [--out lienzo.json]
                                            Exporta el lienzo (answers.flowData)
  attractor flow check <lienzo.json> [<agente>]
                                            Valida nodos, rutas y los allowedTools de cada
                                            subflow contra su especialista
  attractor flow apply <lienzo.json> [<agente>] [--dry-run] [--no-publish] [--force] [--refresh-agents]
                                            Guarda flowData y flow_data iguales y publica;
                                            --refresh-agents copia a cada subflow las
                                            instrucciones actuales de su especialista
  attractor chat <agente> [--user id] [--message m] [--tools] [--trace] [--tokens]
                                            Conversa por turnos por el disparador (status,
                                            handoff, con --tools las herramientas y con
                                            --trace la traza del turno; si el agente responde
                                            «problema técnico», muestra por qué falló;
                                            con --tokens el consumo de cada turno)
  attractor logs <agente> [--since 30m|2h|1d|ISO] [--tool t] [--errors] [--limit N] [--json]
                                            Registros de herramientas: argumentos, errores y
                                            duración; con lienzo suma los especialistas
                                            (--solo-raiz para no hacerlo)
  attractor trace <conversación> [--errors] [--json]
                                            Traza de la conversación: router, trabajadores,
                                            herramientas y el motivo técnico de cada fallo
                                            (requiere ANALYTICS en el rol de la aplicación)
  attractor errors [<agente>] [--since 7d|ISO] [--json]
                                            Dónde se equivoca: turnos fallidos, herramientas y
                                            acciones de datos que fallan, ruteo sin ruta, voz y
                                            flujos (7 días; sin agente, toda la organización;
                                            requiere AGENT ERRORS en el rol de la aplicación)
  attractor trigger <agente> [status|off]   Estado del disparador HTTP, o apagarlo
  attractor memory <agente> [status|on|off] [--especialistas] [--dry-run]
                                            Memoria del cliente (entre conversaciones). Solo
                                            cambia el perfil: no toca prompt ni lienzo y no
                                            publica; --especialistas incluye los del lienzo

Credenciales: con --profile manda ese perfil. Sin él: variables ATTRACTOR_*, .env junto a la
spec, ATTRACTOR_PROFILE o el perfil por defecto (${CONFIG_FILE}).`);
  if (cmd && cmd !== "help" && cmd !== "--help" && cmd !== "-h") process.exit(1);
}

// ---------------------------------------------------------------- Consola

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(question, (a) => { rl.close(); r(a); }));
}

// Lee sin mostrar lo que se escribe (muestra * por carácter).
function askHidden(question) {
  if (!process.stdin.isTTY) return ask(question);
  return new Promise((resolveAnswer) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolveAnswer(value);
        }
        if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (ch === "\u007f" || ch === "\b") {
          if (value) { value = value.slice(0, -1); process.stdout.write("\b \b"); }
          continue;
        }
        value += ch;
        process.stdout.write("*");
      }
    };
    stdin.on("data", onData);
  });
}

function slug(s) {
  return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "default";
}
