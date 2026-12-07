// Memoria del agente. No va en el prompt: vive en el PERFIL del agente
// (service.srv_agent_profile → memoryPolicy), que se lee y escribe con
// GET/PUT /api/service/:code/profile. Se aplica en vivo (no hace falta publicar).
//
// PUT .../profile REEMPLAZA el perfil completo: se lee, se cambia solo memoryPolicy y se
// reenvía todo. Sin perfil, la plataforma usa sus valores por defecto: memoria del cliente
// ENCENDIDA, 30 días, en todas las conversaciones, reconociendo por todos los datos.
//
// Spec:
//   "memory": {
//     "customer": {
//       "enabled": true,
//       "retention": "30d",                      // 1h–8760h o 1d–365d
//       "use_in": ["inbound_messages", "campaign_messages", "inbound_calls", "outbound_calls"],
//       "identify_by": ["channel", "cedula", "phone", "email", "custom"],
//       "custom_label": "número de socio",        // ≤ 60, nombre del identificador propio
//       "variable_names": { "phone": ["numero_llamante"] }   // ≤ 5 por dato, ≤ 40 car.
//     },
//     "conversation": { "enabled": true, "window": 8 }       // mensajes recientes en contexto (0–40)
//   }

import { stableStringify, writeVerified } from "./write.mjs";

export const USE_IN = ["inbound_messages", "campaign_messages", "inbound_calls", "outbound_calls"];
export const IDENTIFIERS = ["channel", "cedula", "phone", "email", "custom"];
export const KEY_IDENTIFIERS = ["cedula", "phone", "email", "custom"];
export const MEMORY_DEFAULTS = { enabled: true, retention: { value: 30, unit: "days" }, useIn: USE_IN, identifiers: IDENTIFIERS, customLabel: "código de cliente" };

export function parseRetention(v) {
  const m = String(v ?? "").trim().match(/^(\d+)\s*(h|d)$/i);
  if (!m) return null;
  const unit = m[2].toLowerCase() === "h" ? "hours" : "days";
  const value = Number(m[1]);
  const max = unit === "hours" ? 8760 : 365;
  return value >= 1 && value <= max ? { value, unit } : null;
}

/** Errores de forma de spec.memory. */
export function validateMemorySpec(mem) {
  const errors = [];
  if (mem === undefined) return errors;
  if (!mem || typeof mem !== "object" || Array.isArray(mem)) return ["memory debe ser un objeto"];
  for (const k of Object.keys(mem)) if (!["customer", "conversation"].includes(k)) errors.push(`memory.${k}: campo desconocido (customer, conversation)`);
  const c = mem.customer;
  if (c !== undefined) {
    if (!c || typeof c !== "object") errors.push("memory.customer debe ser un objeto");
    else {
      for (const k of Object.keys(c)) {
        if (!["enabled", "retention", "use_in", "identify_by", "custom_label", "variable_names"].includes(k)) errors.push(`memory.customer.${k}: campo desconocido`);
      }
      if (c.enabled !== undefined && typeof c.enabled !== "boolean") errors.push("memory.customer.enabled es true o false");
      if (c.retention !== undefined && !parseRetention(c.retention)) errors.push("memory.customer.retention: \"30d\" (1d–365d) o \"12h\" (1h–8760h)");
      if (c.use_in !== undefined) {
        if (!Array.isArray(c.use_in)) errors.push(`memory.customer.use_in: lista de ${USE_IN.join(", ")}`);
        else for (const u of c.use_in) if (!USE_IN.includes(u)) errors.push(`memory.customer.use_in: «${u}» no es válido (${USE_IN.join(", ")})`);
        if (Array.isArray(c.use_in) && !c.use_in.length) errors.push("memory.customer.use_in vacío: para no usarla, pon enabled: false");
      }
      if (c.identify_by !== undefined) {
        if (!Array.isArray(c.identify_by) || !c.identify_by.length) errors.push(`memory.customer.identify_by: lista no vacía de ${IDENTIFIERS.join(", ")}`);
        else for (const u of c.identify_by) if (!IDENTIFIERS.includes(u)) errors.push(`memory.customer.identify_by: «${u}» no es válido (${IDENTIFIERS.join(", ")})`);
      }
      if (c.custom_label !== undefined && (typeof c.custom_label !== "string" || !c.custom_label.trim() || c.custom_label.length > 60)) errors.push("memory.customer.custom_label: texto de 1 a 60 caracteres");
      if (c.variable_names !== undefined) {
        if (!c.variable_names || typeof c.variable_names !== "object" || Array.isArray(c.variable_names)) errors.push("memory.customer.variable_names: objeto { phone: [\"numero_llamante\"] }");
        else for (const [k, list] of Object.entries(c.variable_names)) {
          if (!KEY_IDENTIFIERS.includes(k)) errors.push(`memory.customer.variable_names.${k}: dato no válido (${KEY_IDENTIFIERS.join(", ")})`);
          else if (!Array.isArray(list) || !list.length || list.length > 5 || list.some((x) => typeof x !== "string" || !x.trim() || x.length > 40)) {
            errors.push(`memory.customer.variable_names.${k}: de 1 a 5 nombres de hasta 40 caracteres`);
          }
        }
      }
    }
  }
  const v = mem.conversation;
  if (v !== undefined) {
    if (!v || typeof v !== "object") errors.push("memory.conversation debe ser un objeto");
    else {
      for (const k of Object.keys(v)) if (!["enabled", "window"].includes(k)) errors.push(`memory.conversation.${k}: campo desconocido`);
      if (v.enabled !== undefined && typeof v.enabled !== "boolean") errors.push("memory.conversation.enabled es true o false");
      if (v.window !== undefined && !(Number.isInteger(v.window) && v.window >= 0 && v.window <= 40)) errors.push("memory.conversation.window: entero de 0 a 40");
    }
  }
  return errors;
}

/** spec.memory → memoryPolicy parcial (solo lo que la spec trae). */
export function memoryPolicyFromSpec(mem) {
  if (!mem) return null;
  const policy = {};
  if (mem.customer) {
    const c = mem.customer;
    const out = {};
    if (c.enabled !== undefined) out.enabled = c.enabled;
    if (c.retention !== undefined) out.retention = parseRetention(c.retention);
    if (c.use_in !== undefined) out.useIn = USE_IN.filter((u) => c.use_in.includes(u));
    if (c.identify_by !== undefined) out.identifiers = IDENTIFIERS.filter((u) => c.identify_by.includes(u));
    if (c.custom_label !== undefined) out.customLabel = c.custom_label.trim();
    if (c.variable_names !== undefined) {
      out.identifierKeys = Object.fromEntries(KEY_IDENTIFIERS.filter((k) => c.variable_names[k])
        .map((k) => [k, [...new Set(c.variable_names[k].map((x) => x.trim()))]]));
    }
    policy.customer = out;
  }
  if (mem.conversation) {
    const v = mem.conversation;
    policy.conversation = {
      ...(v.enabled !== undefined ? { enabled: v.enabled } : {}),
      ...(v.window !== undefined ? { window: v.window } : {}),
    };
  }
  return policy;
}

/** Combina lo guardado con lo de la spec (un nivel adentro de customer y conversation). */
export function mergeMemoryPolicy(current = {}, wanted = {}) {
  const out = { ...(current || {}) };
  for (const k of ["customer", "conversation"]) {
    if (wanted[k]) out[k] = { ...(current?.[k] || {}), ...wanted[k] };
  }
  return out;
}

/** Qué cambia (texto legible) entre la política guardada y la deseada. */
export function diffMemory(current = {}, wanted = {}) {
  const diffs = [];
  const fmt = (v) => (v && typeof v === "object" && "unit" in v ? `${v.value}${v.unit === "hours" ? "h" : "d"}` : Array.isArray(v) ? v.join(", ") || "—" : v && typeof v === "object" ? stableStringify(v) : String(v ?? "—"));
  for (const [section, label] of [["customer", "memoria del cliente"], ["conversation", "memoria de la conversación"]]) {
    for (const [k, v] of Object.entries(wanted[section] || {})) {
      const have = current?.[section]?.[k];
      const same = Array.isArray(v) ? stableStringify([...(have || [])].sort()) === stableStringify([...v].sort()) : stableStringify(have) === stableStringify(v);
      if (!same) diffs.push(`${label}: ${k} (${fmt(have)} → ${fmt(v)})`);
    }
  }
  return diffs;
}

/** Cómo queda la memoria del cliente en la práctica (con los valores por defecto). */
export function describeCustomerMemory(customer) {
  const c = { ...MEMORY_DEFAULTS, ...(customer || {}) };
  if (c.enabled === false) return "memoria del cliente apagada";
  if (Array.isArray(c.useIn) && !c.useIn.length) return "memoria del cliente sin conversaciones marcadas (no se usa)";
  const r = c.retention ? `${c.retention.value} ${c.retention.unit === "hours" ? "h" : "días"}` : "30 días";
  return `memoria del cliente encendida${customer ? "" : " (por defecto)"}: ${r}; en ${c.useIn.join(", ")}; reconoce por ${c.identifiers.join(", ")}`;
}

/**
 * Lee el perfil, aplica la memoria de la spec y lo guarda si cambió.
 * @returns {Promise<string[]>} cambios (vacío = sin cambios)
 */
export async function applyMemory(api, serviceCode, policy, { mutate, log = () => {}, delayMs, sleep } = {}) {
  const view = await api("GET", `/service/${serviceCode}/profile`);
  const profile = view?.profile || {};
  const current = profile.memoryPolicy || {};
  const diffs = diffMemory(current, policy);
  if (!diffs.length) {
    log(`· Memoria: sin cambios (${describeCustomerMemory(current.customer)})`);
    return [];
  }
  const nextPolicy = mergeMemoryPolicy(current, policy);
  const body = { profile: { ...profile, memoryPolicy: nextPolicy } };
  const write = () => writeVerified({
    label: "Memoria",
    write: () => api("PUT", `/service/${serviceCode}/profile`, { json: body }),
    read: () => api("GET", `/service/${serviceCode}/profile`),
    expected: { profile: { memoryPolicy: policy } },
    log, ...(delayMs !== undefined ? { delayMs } : {}), ...(sleep ? { sleep } : {}),
  });
  await (mutate ? mutate(`Memoria: ${diffs.join("; ")}`, write) : write());
  return diffs;
}
