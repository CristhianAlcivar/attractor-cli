// Skills del agente: capacidades del catálogo de la plataforma (instrucciones cortas, herramientas
// que piden y cuándo se activan). La spec las declara en `skills`:
//   "skills": ["commercial-intelligence", "product-discovery"]
//   "skills": [{ "skill": "product-discovery", "enabled": false, "priority": 80, "config": {…} }]
//
// API (service-service, permiso SERVICE):
//   GET /api/service/skills                → catálogo [{ id, code, name, activation, enabled,
//                                             requiredTools, permissions, … }] (code = clave)
//   GET /api/service/skills/meta           → { toolCapabilities: [{ id, name, tools: [patrón] }] }
//   GET /api/service/:id/skills            → [{ linkId, enabled, priority, config, skill }]
//   PUT /api/service/:id/skills            → { skills: [{ skill, enabled, priority?, config? }] }
//                                             reemplaza el conjunto completo (máximo 60)
//   GET /api/service/:id/profile           → { profile: { permissions? } } (ausente = sin restricción)
// Los skills se leen en vivo al armar la configuración del bot: no hace falta publicar.

import { writeVerified } from "./write.mjs";

export const MAX_SKILLS = 60;
const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const LINK_KEYS = ["skill", "enabled", "priority", "config"];

/** Errores de forma de `skills` en la spec (sin red). */
export function validateSkillsSpec(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return ["skills es una lista de códigos del catálogo (p. ej. [\"product-discovery\"])"];
  const errors = [];
  if (list.length > MAX_SKILLS) errors.push(`skills: un agente admite como máximo ${MAX_SKILLS}`);
  const seen = new Set();
  for (const [i, item] of list.entries()) {
    const code = typeof item === "string" ? item.trim() : isObj(item) && typeof item.skill === "string" ? item.skill.trim() : "";
    if (!code) { errors.push(`skills[${i}]: escribe el código del skill (texto) o { "skill": "<código>" }`); continue; }
    if (seen.has(code)) errors.push(`skills[${i}]: «${code}» está repetido`);
    seen.add(code);
    if (!isObj(item)) continue;
    for (const k of Object.keys(item)) if (!LINK_KEYS.includes(k)) errors.push(`skills[${i}].${k}: campo desconocido`);
    if (item.enabled !== undefined && typeof item.enabled !== "boolean") errors.push(`skills[${i}].enabled es true o false`);
    if (item.priority !== undefined && !(Number.isInteger(item.priority) && item.priority >= 0 && item.priority <= 100)) errors.push(`skills[${i}].priority: entero de 0 a 100`);
    if (item.config !== undefined && !isObj(item.config)) errors.push(`skills[${i}].config es un objeto`);
  }
  return errors;
}

/** `skills` de la spec → [{ skill, enabled?, priority?, config? }] (solo lo que la spec fija). */
export function normalizeSkills(list = []) {
  return list.map((item) => (typeof item === "string" ? { skill: item.trim() } : { ...item, skill: item.skill.trim() }));
}

export async function readCatalog(api) {
  const data = await api("GET", "/service/skills");
  return Array.isArray(data) ? data : data?.skills || data?.items || [];
}

export async function readAgentSkills(api, serviceCode) {
  const data = await api("GET", `/service/${serviceCode}/skills`);
  return Array.isArray(data) ? data : data?.skills || [];
}

const codeOf = (link) => link?.skill?.code ?? link?.skill ?? null;
const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Códigos del catálogo parecidos a uno que no existe (por partes del código o del nombre). */
export function similarSkills(code, catalog, max = 4) {
  const parts = fold(code).split(/[-_\s]+/).filter((p) => p.length > 3);
  return catalog
    .map((s) => ({ s, score: parts.filter((p) => fold(s.code).includes(p) || fold(s.name).includes(p)).length }))
    .filter((x) => x.score)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((x) => x.s.code);
}

/**
 * Compara lo que tiene el agente con lo que pide la spec.
 * Un código como texto deja el skill activo y conserva la prioridad y la config que ya tuviera;
 * en un objeto, lo que fija reemplaza a lo guardado.
 * @returns {{ errors: string[], add: string[], remove: string[], changed: string[], body: object[], changes: boolean }}
 */
export function planSkills(current = [], wanted = [], catalog = null) {
  const errors = [];
  if (catalog) {
    const byCode = new Map(catalog.map((s) => [s.code, s]));
    for (const w of wanted) {
      const s = byCode.get(w.skill);
      if (!s) {
        const like = similarSkills(w.skill, catalog);
        errors.push(`skill «${w.skill}»: no existe en el catálogo${like.length ? ` (parecidos: ${like.join(", ")})` : ""}`);
      } else if (s.enabled === false) {
        errors.push(`skill «${w.skill}»: está desactivado en el catálogo`);
      }
    }
  }
  const have = new Map(current.map((l) => [codeOf(l), l]));
  const want = new Set(wanted.map((w) => w.skill));
  const add = wanted.filter((w) => !have.has(w.skill)).map((w) => w.skill);
  const remove = [...have.keys()].filter((c) => c && !want.has(c));
  const changed = [];
  const body = wanted.map((w) => {
    const cur = have.get(w.skill);
    const link = {
      skill: w.skill,
      enabled: w.enabled ?? true,
      priority: w.priority !== undefined ? w.priority : cur?.priority ?? undefined,
      config: w.config !== undefined ? w.config : cur?.config ?? undefined,
    };
    if (link.priority == null) delete link.priority;
    if (link.config == null) delete link.config;
    if (cur) {
      const diffs = [];
      if (Boolean(cur.enabled) !== link.enabled) diffs.push(link.enabled ? "activar" : "desactivar");
      if (w.priority !== undefined && cur.priority !== w.priority) diffs.push(`prioridad ${cur.priority ?? "—"} → ${w.priority}`);
      if (w.config !== undefined && !same(cur.config ?? {}, w.config)) diffs.push("config");
      if (diffs.length) changed.push(`${w.skill} (${diffs.join(", ")})`);
    }
    return link;
  });
  return { errors, add, remove, changed, body, changes: Boolean(add.length || remove.length || changed.length) };
}

/** Texto corto del plan para el log. */
export function describeSkillPlan(p) {
  return [
    p.add.length && `agregar ${p.add.join(", ")}`,
    p.remove.length && `quitar ${p.remove.join(", ")}`,
    p.changed.length && `cambiar ${p.changed.join("; ")}`,
  ].filter(Boolean).join(" · ");
}

/** Escribe el conjunto completo y relee hasta ver los mismos códigos y estados. */
export async function writeSkills(api, serviceCode, body, { delayMs, sleep, log } = {}) {
  // `codes` (arreglo = conjunto exacto) detecta un skill de más; `enabled`, el estado de cada uno.
  const view = (links) => ({
    codes: links.map(codeOf),
    enabled: Object.fromEntries(links.map((l) => [codeOf(l), Boolean(l.enabled)])),
  });
  return writeVerified({
    label: "Skills",
    write: () => api("PUT", `/service/${serviceCode}/skills`, { json: { skills: body } }),
    read: async () => view(await readAgentSkills(api, serviceCode)),
    expected: view(body),
    ...(delayMs !== undefined ? { delayMs } : {}), ...(sleep ? { sleep } : {}), ...(log ? { log } : {}),
  });
}

/** ¿El nombre de herramienta coincide con el patrón de una capacidad («calendar_*»)? */
const toolMatches = (tool, pattern) => {
  const t = String(tool).toLowerCase();
  const p = String(pattern).toLowerCase();
  return p.endsWith("*") ? t.startsWith(p.slice(0, -1)) : t === p;
};

/**
 * Avisos de los skills activos, con la misma regla que el panel del agente: una capacidad
 * requerida sin ninguna herramienta del agente que la cumpla (triángulo), o un permiso que el
 * agente no tiene concedido cuando restringe permisos (candado).
 * @param {object[]} skills        entradas del catálogo de los skills activos
 * @param {Set<string>} tools      herramientas del agente (agentTools)
 * @param {string[]|undefined} permissions  profile.permissions (undefined = sin restricción)
 * @param {object[]} capabilities  meta.toolCapabilities
 */
export function skillWarnings(skills, tools, permissions, capabilities = []) {
  const caps = new Map(capabilities.map((c) => [c.id, c]));
  const out = [];
  for (const s of skills) {
    const missingCaps = (s.requiredTools || []).filter((cap) => {
      const patterns = caps.get(cap)?.tools ?? [cap];
      return ![...tools].some((t) => patterns.some((p) => toolMatches(t, p)));
    });
    if (missingCaps.length) {
      out.push(`${s.code}: le falta una herramienta para ${missingCaps.map((c) => caps.get(c)?.name ?? c).join(", ")}; sin ella el skill avisa y no hace esa parte`);
    }
    if (Array.isArray(permissions)) {
      const lacking = (s.permissions || []).filter((p) => !permissions.includes(p));
      if (lacking.length) out.push(`${s.code}: bloqueado, el agente restringe permisos y no tiene ${lacking.join(", ")}`);
    }
  }
  return out;
}
