// Revisión estática de las expresiones del lienzo (routes[].requires, condiciones), con la misma
// gramática que agents-ai/agent/orchestration/condition_eval.py: un subconjunto de Python.
//
//   shared.cliente_valido == true and not has(shared.bloqueo)
//   any_of(shared.intencion, "agencia", "mi_tarjeta")
//
// Nombres: shared, worker, inputs, lastUserMessage, last_user_message, true/false/null (y
// True/False/None). Funciones: contains, starts_with/startsWith, ends_with/endsWith, has,
// any_of/anyOf, len, lower, upper, number. Operadores: and, or, not, ==, !=, <, <=, >, >=, in,
// not in, - y + unarios. Sin aritmética, sin argumentos por nombre, sin atributos que empiecen
// por «_». Máximo 500 caracteres.

const NAMES = new Set(["shared", "worker", "inputs", "lastUserMessage", "last_user_message", "true", "false", "null", "True", "False", "None"]);
const FUNCTIONS = new Set(["contains", "starts_with", "startsWith", "ends_with", "endsWith", "has", "any_of", "anyOf", "len", "lower", "upper", "number"]);
const MAX_CHARS = 500;

const TYPO = { "&&": "and", "||": "or", "!": "not", "===": "==", "!==": "!=" };

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    if (TYPO[three]) throw new Error(`«${three}» no existe: usa «${TYPO[three]}»`);
    if (TYPO[two]) throw new Error(`«${two}» no existe: usa «${TYPO[two]}»`);
    if (["==", "<=", ">="].includes(two) || two === "!=") { out.push({ t: "op", v: two }); i += 2; continue; }
    if (c === "!") throw new Error("«!» no existe: usa «not»");
    if (c === "=") throw new Error("«=» asigna: para comparar usa «==»");
    if ("<>".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    if ("()[],.+-".includes(c)) {
      // .5 es un número
      if (c === "." && /\d/.test(src[i + 1] ?? "") && !/[\w)\]]/.test(src[i - 1] ?? "")) {
        const m = src.slice(i).match(/^\.\d+/); out.push({ t: "num", v: m[0] }); i += m[0].length; continue;
      }
      out.push({ t: c }); i++; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      if (j >= src.length) throw new Error("texto sin cerrar (falta una comilla)");
      out.push({ t: "str", v: src.slice(i + 1, j) }); i = j + 1; continue;
    }
    const num = src.slice(i).match(/^\d+(\.\d+)?([eE][+-]?\d+)?/);
    if (num) { out.push({ t: "num", v: num[0] }); i += num[0].length; continue; }
    const id = src.slice(i).match(/^[A-Za-z_À-ɏ][\wÀ-ɏ]*/);
    if (id) { out.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    throw new Error(`carácter no permitido «${c}»`);
  }
  return out;
}

function parse(tokens) {
  let p = 0;
  const peek = (k = 0) => tokens[p + k];
  const isKw = (v) => peek()?.t === "id" && peek().v === v;
  const expect = (t) => { if (peek()?.t !== t) throw new Error(`falta «${t}»`); return tokens[p++]; };

  const or = () => { and(); while (isKw("or")) { p++; and(); } };
  const and = () => { not(); while (isKw("and")) { p++; not(); } };
  const not = () => { if (isKw("not")) { p++; not(); } else cmp(); };
  const cmpOp = () => {
    if (peek()?.t === "op") { p++; return true; }
    if (isKw("in")) { p++; return true; }
    if (isKw("not") && peek(1)?.t === "id" && peek(1).v === "in") { p += 2; return true; }
    if (isKw("is")) throw new Error("«is» no está permitido: usa «==» o has()");
    return false;
  };
  const cmp = () => { unary(); while (cmpOp()) unary(); };
  const unary = () => { if (peek()?.t === "-" || peek()?.t === "+") { p++; unary(); } else postfix(); };
  const postfix = () => {
    const first = peek();
    const called = first?.t === "id" && peek(1)?.t === "(";
    primary(called);
    for (;;) {
      if (peek()?.t === ".") {
        p++;
        const a = expect("id");
        if (a.v.startsWith("_")) throw new Error("no se permiten atributos que empiezan por «_»");
      } else if (peek()?.t === "[") {
        p++; or(); expect("]");
      } else if (peek()?.t === "(") {
        if (!called) throw new Error("solo se pueden llamar las funciones permitidas");
        p++;
        if (peek()?.t !== ")") {
          for (;;) {
            if (peek()?.t === "id" && peek(1)?.t === "op" && peek(1).v === "=") throw new Error("los argumentos por nombre no están permitidos");
            or();
            if (peek()?.t === ",") { p++; continue; }
            break;
          }
        }
        expect(")");
      } else break;
    }
    if (peek()?.t === "+" || peek()?.t === "-") throw new Error("no se permite aritmética (+, -)");
  };
  const primary = (called) => {
    const tk = peek();
    if (!tk) throw new Error("la expresión termina antes de tiempo");
    if (tk.t === "num" || tk.t === "str") { p++; return; }
    if (tk.t === "id") {
      p++;
      if (["and", "or", "not", "in"].includes(tk.v)) throw new Error(`«${tk.v}» fuera de lugar`);
      if (called) {
        if (!FUNCTIONS.has(tk.v)) throw new Error(`función no permitida: ${tk.v}() (permitidas: ${[...FUNCTIONS].join(", ")})`);
        return;
      }
      if (!NAMES.has(tk.v)) {
        throw new Error(`nombre no permitido: ${tk.v}${/^[a-z_][\w]*$/.test(tk.v) ? ` (¿quisiste decir shared.${tk.v}?)` : ""}`);
      }
      return;
    }
    if (tk.t === "(" || tk.t === "[") {
      const close = tk.t === "(" ? ")" : "]";
      p++;
      if (peek()?.t !== close) {
        for (;;) { or(); if (peek()?.t === ",") { p++; if (peek()?.t === close) break; continue; } break; }
      }
      expect(close);
      return;
    }
    throw new Error(`«${tk.v ?? tk.t}» fuera de lugar`);
  };

  or();
  if (p < tokens.length) {
    const tk = tokens[p];
    throw new Error(`sobra «${tk.v ?? tk.t}»${tk.t === "id" ? " (¿falta and/or o un operador?)" : ""}`);
  }
}

/**
 * ¿La plataforma puede evaluar la expresión? Vacía = sí.
 * @returns {string|null} el motivo si no se puede, o null
 */
export function conditionProblem(expression) {
  const src = String(expression ?? "").trim();
  if (!src) return null;
  if (src.length > MAX_CHARS) return `tiene ${src.length} caracteres (máximo ${MAX_CHARS})`;
  try {
    parse(tokenize(src));
    return null;
  } catch (err) {
    return err.message;
  }
}

/** Variables shared.x que usa la expresión. */
export function sharedVariables(expression) {
  const out = new Set();
  for (const m of String(expression ?? "").matchAll(/\bshared\s*\.\s*([A-Za-z_]\w*)|\bshared\s*\[\s*["']([^"']+)["']\s*\]/g)) out.add(m[1] ?? m[2]);
  return [...out];
}
