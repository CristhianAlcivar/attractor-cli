// Lo que comparten `attractor flow`, `chat` y `logs`: conectarse con las credenciales del perfil,
// encontrar el agente por nombre o código y encender el disparador HTTP mientras se usa.

import { createClient, findServiceByName, readService, resolveWorkspace, serviceBody } from "./api.mjs";
import { mergeIntegrations, writeVerified } from "./write.mjs";
import { triggerPlan } from "./testing.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();

/** Cliente con token y workspace resueltos (credenciales ya en process.env). */
export async function connectClient({ env = process.env, workspace, normalizeBaseUrl, log = () => {} } = {}) {
  const base = normalizeBaseUrl(env.ATTRACTOR_BASE_URL || "");
  const clientId = env.ATTRACTOR_CLIENT_ID;
  const clientSecret = env.ATTRACTOR_CLIENT_SECRET;
  if (!base || !clientId || !clientSecret) throw new Error("No hay credenciales. Conéctate con: attractor login");
  const client = createClient({ base, clientId, clientSecret, log });
  await client.getToken();
  const ws = await resolveWorkspace(client, workspace ?? env.ATTRACTOR_WORKSPACE ?? "");
  return { base, client, api: client.api, workspace: ws };
}

/** Agente por código (uuid) o por nombre (exacto; si no, sin tildes ni mayúsculas). */
export async function findAgent(api, nameOrCode) {
  if (!nameOrCode) throw new Error("Falta el agente (nombre o código).");
  if (UUID_RE.test(nameOrCode)) return readService(api, nameOrCode);
  const exact = await findServiceByName(api, nameOrCode);
  if (exact) return readService(api, exact.code);
  const data = await api("GET", `/service?page=1&limit=50&search=${encodeURIComponent(nameOrCode)}`);
  const list = data.services || data.items || [];
  const loose = list.filter((s) => fold(s.name) === fold(nameOrCode));
  if (loose.length === 1) return readService(api, loose[0].code);
  const similar = list.map((s) => `«${s.name}»`).slice(0, 8);
  throw new Error(`No existe el agente «${nameOrCode}» en este workspace.${similar.length ? ` Parecidos: ${similar.join(", ")}` : ""}`);
}

// La escritura se verifica releyendo con espera (writeVerified): justo después de guardar, leer el
// agente todavía puede devolver el disparador anterior.
export async function putTrigger(api, service, httpTrigger, { delayMs = 1500, sleep } = {}) {
  const integrations = mergeIntegrations(service.integrations, { http_trigger: httpTrigger });
  return writeVerified({
    label: "Disparador HTTP",
    write: () => api("PUT", `/service/${service.code}`, { json: serviceBody(service, { integrations }) }),
    read: () => readService(api, service.code),
    expected: { integrations: { http_trigger: httpTrigger } },
    delayMs, ...(sleep ? { sleep } : {}),
  });
}

/**
 * Enciende el disparador si hace falta. Devuelve el token y `restore()` para dejarlo como estaba.
 */
export async function ensureTrigger(api, service, { keep = false, newToken, log = () => {}, delayMs, sleep } = {}) {
  const p = triggerPlan(service.integrations?.http_trigger, { keep, newToken });
  if (!p.change) return { token: p.token, restore: async () => {} };
  await putTrigger(api, service, p.change, { delayMs, sleep });
  log(`· Disparador HTTP encendido (${p.why})`);
  return {
    token: p.token,
    restore: async () => {
      if (!p.restore) return;
      const fresh = await readService(api, service.code);
      await putTrigger(api, fresh, p.restore, { delayMs, sleep });
      log(p.restore.enabled ? "· Disparador HTTP devuelto a su configuración anterior" : "· Disparador HTTP apagado de nuevo");
    },
  };
}

/**
 * Apaga el disparador HTTP si está encendido (deja el token como está).
 * @returns {Promise<boolean>} true si lo apagó
 */
export async function disableTrigger(api, service, { delayMs, sleep } = {}) {
  const current = service.integrations?.http_trigger;
  if (!current?.enabled) return false;
  await putTrigger(api, service, { ...current, enabled: false }, { delayMs, sleep });
  return true;
}
