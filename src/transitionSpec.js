/**
 * The transition language: how two shots of an edit are joined, as data. A transition (an edit list entry's `effect`)
 * is a spec,
 *
 *   { mask: "<expression>", dip?: { color: "#rrggbb", amount: "<expression>" } }
 *
 * `mask` says how much of the NEW picture shows at each point of the frame, 0 (none, the old picture) to 1 (all, the
 * new one), as a formula of
 *   u, v   the place in the frame, 0..1 from the left and from the top,
 *   p      how far the transition is, 0..1,
 *   a      the frame's width over its height.
 * `dip` lays a colour over the result as much as `amount` (a formula of p, 0..1) says: a flash, or a dip through black.
 * The three classic transitions are specs too (PRESETS). A spec is valid when its formulas parse with the functions below,
 * stay finite, and the picture starts as the old one (p 0) and ends as the new one (p 1): see checkSpec.
 *
 * Formulas are arithmetic: numbers, u v p a, + - * / ( ), the comparisons < > <= >= == != (1 when true, else 0), && || !
 * and the functions of FUNCTIONS. They are compiled, never run as text: toFfmpeg gives the expression of ffmpeg's blend
 * filter, toGlsl the same formula for a shader, evaluate the same in JavaScript, each defined alike (mod, pow and sqrt
 * included), so the render, the editor's live picture and the checks agree.
 */

export const VARIABLES = ['u', 'v', 'p', 'a'];
export const MAX_EXPRESSION_LENGTH = 400;
export const MAX_NODES = 150;
export const MAX_DEPTH = 24;
export const MAX_NAME_LENGTH = 60;

const num = (v) => ({ t: 'num', v });
const fnode = (f, ...args) => ({ t: 'call', f, args });

/**
 * One definition per function: its argument count, how it is written for ffmpeg's expression language and for GLSL (each
 * given the arguments as text), and what it is in JavaScript. Booleans are 0 and 1.
 */
export const FUNCTIONS = {
  abs: { n: 1, ff: ([x]) => `abs(${x})`, gl: ([x]) => `abs(${x})`, js: Math.abs },
  sign: { n: 1, ff: ([x]) => `gt(${x},0)-lt(${x},0)`, gl: ([x]) => `sign(${x})`, js: Math.sign },
  floor: { n: 1, ff: ([x]) => `floor(${x})`, gl: ([x]) => `floor(${x})`, js: Math.floor },
  ceil: { n: 1, ff: ([x]) => `ceil(${x})`, gl: ([x]) => `ceil(${x})`, js: Math.ceil },
  fract: { n: 1, ff: ([x]) => `(${x}-floor(${x}))`, gl: ([x]) => `(${x}-floor(${x}))`, js: (x) => x - Math.floor(x) },
  sqrt: { n: 1, ff: ([x]) => `sqrt(max(${x},0))`, gl: ([x]) => `sqrt(max(${x},0.0))`, js: (x) => Math.sqrt(Math.max(x, 0)) },
  sin: { n: 1, ff: ([x]) => `sin(${x})`, gl: ([x]) => `sin(${x})`, js: Math.sin },
  cos: { n: 1, ff: ([x]) => `cos(${x})`, gl: ([x]) => `cos(${x})`, js: Math.cos },
  atan2: { n: 2, ff: ([y, x]) => `atan2(${y},${x})`, gl: ([y, x]) => `atan(${y},${x})`, js: Math.atan2 },
  hypot: { n: 2, ff: ([x, y]) => `hypot(${x},${y})`, gl: ([x, y]) => `length(vec2(${x},${y}))`, js: Math.hypot },
  pow: { n: 2, ff: ([x, y]) => `pow(max(${x},0),${y})`, gl: ([x, y]) => `pow(max(${x},0.0),${y})`, js: (x, y) => Math.pow(Math.max(x, 0), y) },
  min: { n: 2, ff: ([x, y]) => `min(${x},${y})`, gl: ([x, y]) => `min(${x},${y})`, js: Math.min },
  max: { n: 2, ff: ([x, y]) => `max(${x},${y})`, gl: ([x, y]) => `max(${x},${y})`, js: Math.max },
  mod: { n: 2, ff: ([x, y]) => `(${x}-(${y})*floor((${x})/(${y})))`, gl: ([x, y]) => `(${x}-(${y})*floor((${x})/(${y})))`, js: (x, y) => x - y * Math.floor(x / y) },
  clip: { n: 3, ff: ([x, lo, hi]) => `clip(${x},${lo},${hi})`, gl: ([x, lo, hi]) => `clamp(${x},${lo},${hi})`, js: (x, lo, hi) => Math.min(Math.max(x, lo), hi) },
  mix: { n: 3, ff: ([a, b, t]) => `((${a})+((${b})-(${a}))*(${t}))`, gl: ([a, b, t]) => `((${a})+((${b})-(${a}))*(${t}))`, js: (a, b, t) => a + (b - a) * t },
  smoothstep: {
    n: 3,
    ff: ([e0, e1, x]) => `(clip((${x}-(${e0}))/((${e1})-(${e0})),0,1)*clip((${x}-(${e0}))/((${e1})-(${e0})),0,1)*(3-2*clip((${x}-(${e0}))/((${e1})-(${e0})),0,1)))`,
    gl: ([e0, e1, x]) => `smoothstep(${e0},${e1},${x})`,
    js: (e0, e1, x) => { const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1); return t * t * (3 - 2 * t); },
  },
  step: { n: 2, ff: ([e, x]) => `gte(${x},${e})`, gl: ([e, x]) => `float(${x}>=${e})`, js: (e, x) => Number(x >= e) },
  lt: { n: 2, ff: ([x, y]) => `lt(${x},${y})`, gl: ([x, y]) => `float(${x}<${y})`, js: (x, y) => Number(x < y) },
  gt: { n: 2, ff: ([x, y]) => `gt(${x},${y})`, gl: ([x, y]) => `float(${x}>${y})`, js: (x, y) => Number(x > y) },
  lte: { n: 2, ff: ([x, y]) => `lte(${x},${y})`, gl: ([x, y]) => `float(${x}<=${y})`, js: (x, y) => Number(x <= y) },
  gte: { n: 2, ff: ([x, y]) => `gte(${x},${y})`, gl: ([x, y]) => `float(${x}>=${y})`, js: (x, y) => Number(x >= y) },
  eq: { n: 2, ff: ([x, y]) => `eq(${x},${y})`, gl: ([x, y]) => `float(${x}==${y})`, js: (x, y) => Number(x === y) },
  if: { n: 3, ff: ([c, x, y]) => `if(${c},${x},${y})`, gl: ([c, x, y]) => `((${c})!=0.0?(${x}):(${y}))`, js: (c, x, y) => (c !== 0 ? x : y) },
};

/** The operators, each as the function it is: a < b is lt(a, b), a && b is both true. */
const BINARY = {
  '+': { prec: 4, ff: (a, b) => `(${a}+${b})`, gl: (a, b) => `(${a}+${b})`, js: (a, b) => a + b },
  '-': { prec: 4, ff: (a, b) => `(${a}-${b})`, gl: (a, b) => `(${a}-${b})`, js: (a, b) => a - b },
  '*': { prec: 5, ff: (a, b) => `(${a}*${b})`, gl: (a, b) => `(${a}*${b})`, js: (a, b) => a * b },
  '/': { prec: 5, ff: (a, b) => `(${a}/${b})`, gl: (a, b) => `(${a}/${b})`, js: (a, b) => a / b },
  '<': { prec: 3, ff: (a, b) => `lt(${a},${b})`, gl: (a, b) => `float(${a}<${b})`, js: (a, b) => Number(a < b) },
  '>': { prec: 3, ff: (a, b) => `gt(${a},${b})`, gl: (a, b) => `float(${a}>${b})`, js: (a, b) => Number(a > b) },
  '<=': { prec: 3, ff: (a, b) => `lte(${a},${b})`, gl: (a, b) => `float(${a}<=${b})`, js: (a, b) => Number(a <= b) },
  '>=': { prec: 3, ff: (a, b) => `gte(${a},${b})`, gl: (a, b) => `float(${a}>=${b})`, js: (a, b) => Number(a >= b) },
  '==': { prec: 2, ff: (a, b) => `eq(${a},${b})`, gl: (a, b) => `float(${a}==${b})`, js: (a, b) => Number(a === b) },
  '!=': { prec: 2, ff: (a, b) => `(1-eq(${a},${b}))`, gl: (a, b) => `float(${a}!=${b})`, js: (a, b) => Number(a !== b) },
  '&&': { prec: 1, ff: (a, b) => `gt(abs(${a})*abs(${b}),0)`, gl: (a, b) => `float((${a})!=0.0&&(${b})!=0.0)`, js: (a, b) => Number(a !== 0 && b !== 0) },
  '||': { prec: 0, ff: (a, b) => `gt(abs(${a})+abs(${b}),0)`, gl: (a, b) => `float((${a})!=0.0||(${b})!=0.0)`, js: (a, b) => Number(a !== 0 || b !== 0) },
};

const fail = (message) => Object.assign(new Error(message), { transition: true });

function tokenize(text) {
  const tokens = [];
  const re = /\s*(?:(\d+\.?\d*|\.\d+)|([a-z][a-z0-9_]*)|(<=|>=|==|!=|&&|\|\||[-+*/<>!(),]))/gy;
  let at = 0;
  while (at < text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) {
      if (/^\s*$/.test(text.slice(at))) break;
      throw fail(`unexpected "${text.slice(at).trim().slice(0, 12)}"`);
    }
    at = re.lastIndex;
    tokens.push(m[1] !== undefined ? { n: Number(m[1]) } : m[2] !== undefined ? { id: m[2] } : { op: m[3] });
  }
  return tokens;
}

/** The syntax tree of a formula. Throws an Error (`transition: true`) saying what is wrong. */
export function parse(text) {
  if (typeof text !== 'string' || !text.trim()) throw fail('the formula is empty');
  if (text.length > MAX_EXPRESSION_LENGTH) throw fail(`the formula is longer than ${MAX_EXPRESSION_LENGTH} characters`);
  const tokens = tokenize(text);
  let at = 0;
  let nodes = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++];
  const count = (node, depth) => {
    nodes += 1;
    if (nodes > MAX_NODES) throw fail('the formula is too long');
    if (depth > MAX_DEPTH) throw fail('the formula is nested too deeply');
    return node;
  };
  function primary(depth) {
    const t = take();
    if (!t) throw fail('the formula ends too soon');
    if (t.n !== undefined) {
      if (!Number.isFinite(t.n)) throw fail('a number is not finite');
      return count(num(t.n), depth);
    }
    if (t.id !== undefined) {
      if (peek()?.op === '(') {
        const def = FUNCTIONS[t.id];
        if (!def) throw fail(`unknown function ${t.id}`);
        take();
        const args = [];
        if (peek()?.op !== ')') {
          do args.push(expr(0, depth + 1)); while (peek()?.op === ',' && take());
        }
        if (take()?.op !== ')') throw fail(`${t.id}( is not closed`);
        if (args.length !== def.n) throw fail(`${t.id} takes ${def.n} values, not ${args.length}`);
        return count(fnode(t.id, ...args), depth);
      }
      if (!VARIABLES.includes(t.id)) throw fail(`unknown name ${t.id} (use ${VARIABLES.join(', ')})`);
      return count({ t: 'var', n: t.id }, depth);
    }
    if (t.op === '(') {
      const inner = expr(0, depth + 1);
      if (take()?.op !== ')') throw fail('a bracket is not closed');
      return inner;
    }
    if (t.op === '-') return count({ t: 'un', op: '-', x: unary(depth + 1) }, depth);
    if (t.op === '!') return count({ t: 'un', op: '!', x: unary(depth + 1) }, depth);
    throw fail(`unexpected ${t.op}`);
  }
  const unary = (depth) => primary(depth);
  function expr(min, depth) {
    let left = primary(depth);
    for (;;) {
      const t = peek();
      const def = t?.op && BINARY[t.op];
      if (!def || def.prec < min) return left;
      take();
      const right = expr(def.prec + 1, depth + 1);
      left = count({ t: 'bin', op: t.op, l: left, r: right }, depth);
    }
  }
  const tree = expr(0, 0);
  if (at < tokens.length) throw fail(`unexpected ${tokens[at].op ?? tokens[at].id ?? tokens[at].n}`);
  return tree;
}

const fixed = (n) => {
  const s = String(+n.toPrecision(12));
  return s.includes('e') ? n.toFixed(12).replace(/0+$/, '').replace(/\.$/, '') : s;
};

/** The formula as an expression of ffmpeg's blend filter; `vars` gives the text each name stands for. */
export function toFfmpeg(node, vars) {
  switch (node.t) {
    case 'num': return fixed(node.v);
    case 'var': return vars[node.n];
    case 'un': return node.op === '-' ? `(-${toFfmpeg(node.x, vars)})` : `eq(${toFfmpeg(node.x, vars)},0)`;
    case 'bin': return BINARY[node.op].ff(toFfmpeg(node.l, vars), toFfmpeg(node.r, vars));
    default: return FUNCTIONS[node.f].ff(node.args.map((a) => toFfmpeg(a, vars)));
  }
}

const glFloat = (n) => { const s = fixed(n); return /[.e]/.test(s) ? s : `${s}.0`; };

/** The same formula as GLSL (floats), `vars` giving the text of each name. */
export function toGlsl(node, vars) {
  switch (node.t) {
    case 'num': return glFloat(node.v);
    case 'var': return vars[node.n];
    case 'un': return node.op === '-' ? `(-${toGlsl(node.x, vars)})` : `float((${toGlsl(node.x, vars)})==0.0)`;
    case 'bin': return BINARY[node.op].gl(toGlsl(node.l, vars), toGlsl(node.r, vars));
    default: return FUNCTIONS[node.f].gl(node.args.map((a) => toGlsl(a, vars)));
  }
}

/** The formula's value at `vars` ({ u, v, p, a }). */
export function evaluate(node, vars) {
  switch (node.t) {
    case 'num': return node.v;
    case 'var': return vars[node.n];
    case 'un': return node.op === '-' ? -evaluate(node.x, vars) : Number(evaluate(node.x, vars) === 0);
    case 'bin': return BINARY[node.op].js(evaluate(node.l, vars), evaluate(node.r, vars));
    default: return FUNCTIONS[node.f].js(...node.args.map((a) => evaluate(a, vars)));
  }
}

/** Which of u, v, p, a a formula uses. */
export function usesOf(node, found = new Set()) {
  if (node.t === 'var') found.add(node.n);
  for (const child of node.t === 'un' ? [node.x] : node.t === 'bin' ? [node.l, node.r] : node.t === 'call' ? node.args : []) usesOf(child, found);
  return found;
}

/** The three classic transitions, as specs: the new picture fades in over the old one, through black, or wipes in from the left. */
export const PRESETS = {
  blend: { mask: 'p' },
  black: { mask: 'p >= 0.5', dip: { color: '#000000', amount: '1 - abs(1 - 2*p)' } },
  wipe: { mask: 'u < p' },
};

/** `raw` as a spec ({ mask, dip? } with trimmed formulas that parse), or null. */
export function sanitizeSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  try {
    const mask = typeof raw.mask === 'string' ? raw.mask.trim() : '';
    parse(mask);
    const spec = { mask };
    if (raw.dip != null) {
      const color = typeof raw.dip.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.dip.color) ? raw.dip.color.toLowerCase() : null;
      const amount = typeof raw.dip.amount === 'string' ? raw.dip.amount.trim() : '';
      if (!color) return null;
      parse(amount);
      spec.dip = { color, amount };
    }
    return spec;
  } catch {
    return null;
  }
}

const SAMPLE_P = [0, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1];
const GRID = 9;
/** How little of the new picture may show at the start (and of the old one at the end), and of a dip at either. */
export const END_TOLERANCE = 0.03;

/**
 * Whether a spec can be rendered and is a transition: its formulas give finite numbers over the frame at every step, the
 * picture is the old one at p 0 and the new one at p 1, and a dip is gone at both ends. `{ ok: true }` or
 * `{ ok: false, reason }` (the reason names what to change, for the person or the model that asked).
 */
export function checkSpec(spec, aspect = 16 / 9) {
  const clean = sanitizeSpec(spec);
  if (!clean) return { ok: false, reason: 'the transition has no usable formula' };
  let mask;
  let amount = null;
  try {
    mask = parse(clean.mask);
    if (clean.dip) amount = parse(clean.dip.amount);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  const at = (p, u, v) => Math.min(1, Math.max(0, evaluate(mask, { u, v, p, a: aspect })));
  let low = 1;
  let high = 0;
  let atStart = 0;
  let atEnd = 1;
  for (const p of SAMPLE_P) {
    for (let i = 0; i < GRID; i += 1) {
      for (let j = 0; j < GRID; j += 1) {
        const [u, v] = [(i + 0.5) / GRID, (j + 0.5) / GRID];
        const raw = evaluate(mask, { u, v, p, a: aspect });
        if (!Number.isFinite(raw)) return { ok: false, reason: `the formula is not a number at p = ${p}, u = ${u.toFixed(2)}, v = ${v.toFixed(2)}` };
        const m = at(p, u, v);
        if (p === 0) atStart = Math.max(atStart, m);
        if (p === 1) atEnd = Math.min(atEnd, m);
        low = Math.min(low, m);
        high = Math.max(high, m);
      }
    }
    if (amount) {
      const d = evaluate(amount, { u: 0.5, v: 0.5, p, a: aspect });
      if (!Number.isFinite(d)) return { ok: false, reason: `the dip is not a number at p = ${p}` };
      if ((p === 0 || p === 1) && Math.abs(d) > END_TOLERANCE) return { ok: false, reason: 'the dip must be gone at the start and at the end (its amount 0 at p = 0 and p = 1)' };
    }
  }
  if (atStart > END_TOLERANCE) return { ok: false, reason: 'at the start (p = 0) the picture must be the old one: the mask must be 0 everywhere' };
  if (atEnd < 1 - END_TOLERANCE) return { ok: false, reason: 'at the end (p = 1) the picture must be the new one: the mask must be 1 everywhere' };
  if (high - low < 0.5) return { ok: false, reason: 'the mask hardly changes' };
  return { ok: true };
}

/** The spec of an effect: its own (kind `custom`), or the classic one its kind names. Null when it has none. */
export function effectSpec(effect) {
  if (!effect) return null;
  if (effect.kind === 'custom') return sanitizeSpec(effect.spec);
  return PRESETS[effect.kind] ?? null;
}

/** `#rrggbb` as the 0xRRGGBB ffmpeg's colour source takes. */
export const ffmpegColor = (hex) => `0x${hex.slice(1)}`;
