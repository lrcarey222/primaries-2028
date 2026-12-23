/* A small offline simulator of Realtime Database security rules, for the
   generated rules (lib/firebase_rules.js). Test helper only; never shipped.

   It evaluates the rule expressions the generator emits (auth, now, root,
   data, newData, $variables, child/parent/exists/val/hasChild/hasChildren,
   isString/isNumber/isBoolean, length, matches/beginsWith/endsWith/contains,
   === !== < <= > >= && || ! +) with the documented semantics:

     - .read and .write CASCADE: access is granted when any rule on the path
       from the root down to the location is true; a deeper rule cannot take
       back what a shallower one granted, and rules below the location are
       not consulted ("rules are not filters");
     - .validate does NOT cascade: every .validate rule on a node with
       non-null new data in the written subtree must be true; deletes are
       never validated;
     - a multi-path update is all or nothing, and newData everywhere is the
       state after the whole update;
     - a rule that throws (a method on null, child(null)) is false;
     - {".sv": "timestamp"} becomes the server's `now` before the rules run.

   Whether .validate rules on the ANCESTORS of a written location also run is
   not spelled out in the documentation, so every write is evaluated BOTH ways
   and the two must agree: the generated rules must never depend on it. */

/* String methods the rules language has and JavaScript lacks. Defined once,
   non-enumerable, in this test process only. */
for (const [name, fn] of Object.entries({
  matches(re) { return re instanceof RegExp && re.test(this); },
  beginsWith(s) { if (typeof s !== "string") throw new TypeError("beginsWith needs a string"); return this.startsWith(s); },
  contains(s) { if (typeof s !== "string") throw new TypeError("contains needs a string"); return this.includes(s); },
})) {
  if (!(name in String.prototype)) Object.defineProperty(String.prototype, name, { value: fn, configurable: true, writable: true });
}

const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const split = (path) => String(path).split("/").filter(Boolean);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function getAt(tree, parts) {
  let n = tree;
  for (const k of parts) {
    if (!isObj(n) || !(k in n)) return null;
    n = n[k];
  }
  return n ?? null;
}

/** Remove empty objects (the database stores no empty nodes). */
function prune(v) {
  if (!isObj(v)) return v;
  for (const k of Object.keys(v)) {
    v[k] = prune(v[k]);
    if (v[k] === null || (isObj(v[k]) && !Object.keys(v[k]).length)) delete v[k];
  }
  return v;
}

function setAt(tree, parts, value) {
  if (!parts.length) return prune(clone(value)) ?? {};
  const root = isObj(tree) ? tree : {};
  let n = root;
  for (const k of parts.slice(0, -1)) {
    if (!isObj(n[k])) n[k] = {};
    n = n[k];
  }
  n[parts.at(-1)] = clone(value);
  return prune(root);
}

function serverValues(v, now) {
  if (isObj(v)) {
    if (v[".sv"] === "timestamp" && Object.keys(v).length === 1) return now;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, serverValues(x, now)]));
  }
  return v;
}

class Snap {
  constructor(tree, parts) { this.tree = tree; this.parts = parts; }
  val() { const v = getAt(this.tree, this.parts); return isObj(v) ? clone(v) : v; }
  exists() { return getAt(this.tree, this.parts) !== null; }
  child(key) {
    if (typeof key !== "string" || key === "") throw new TypeError(`child() needs a non-empty string, got ${JSON.stringify(key)}`);
    return new Snap(this.tree, [...this.parts, ...split(key)]);
  }
  parent() {
    if (!this.parts.length) throw new TypeError("the root has no parent");
    return new Snap(this.tree, this.parts.slice(0, -1));
  }
  hasChild(key) { return this.child(key).exists(); }
  hasChildren(keys) {
    const v = getAt(this.tree, this.parts);
    if (keys === undefined) return isObj(v) && Object.keys(v).length > 0;
    return keys.every((k) => this.child(k).exists());
  }
  isString() { return typeof getAt(this.tree, this.parts) === "string"; }
  isNumber() { return typeof getAt(this.tree, this.parts) === "number"; }
  isBoolean() { return typeof getAt(this.tree, this.parts) === "boolean"; }
}

const compiled = new Map();
function evaluate(expr, ctx) {
  if (expr === true || expr === false) return expr;
  if (typeof expr !== "string") throw new TypeError(`a rule must be a boolean or a string, got ${JSON.stringify(expr)}`);
  const names = Object.keys(ctx);
  const key = `${names.join(",")}|${expr}`;
  let fn = compiled.get(key);
  if (!fn) {
    // eslint-disable-next-line no-new-func
    fn = new Function(...names, `return (${expr});`);
    compiled.set(key, fn);
  }
  try {
    return fn(...names.map((n) => ctx[n])) === true;
  } catch {
    return false;
  }
}

/** The rule nodes from the root to `parts`, each with the $variables bound so far. */
function ruleChain(rules, parts) {
  const chain = [{ node: rules.rules, vars: {}, depth: 0 }];
  let node = rules.rules;
  let vars = {};
  for (let i = 0; i < parts.length; i += 1) {
    const k = parts[i];
    if (!isObj(node)) break;
    let next = null;
    if (k in node && !k.startsWith("$") && !k.startsWith(".")) next = node[k];
    else {
      const wild = Object.keys(node).find((x) => x.startsWith("$"));
      if (wild) { next = node[wild]; vars = { ...vars, [wild]: k }; }
    }
    if (!next) break;
    node = next;
    chain.push({ node, vars, depth: i + 1 });
  }
  return chain;
}

function childRule(node, key) {
  if (!isObj(node)) return { node: null, varName: null };
  if (key in node && !key.startsWith("$") && !key.startsWith(".")) return { node: node[key], varName: null };
  const wild = Object.keys(node).find((x) => x.startsWith("$"));
  return wild ? { node: node[wild], varName: wild } : { node: null, varName: null };
}

/**
 * A database guarded by `rules`.
 * @param {object} rules  the generated {rules: {...}} document
 * @param {object} initial the starting tree (written without rules, like the console)
 */
export function createDatabase(rules, initial = {}) {
  let tree = clone(initial) ?? {};
  const ctxFor = ({ auth, now, oldTree, newTree, parts, vars }) => ({
    auth: auth ?? null,
    now,
    root: new Snap(oldTree, []),
    data: new Snap(oldTree, parts),
    newData: new Snap(newTree, parts),
    ...vars,
  });

  function canRead(path, { auth, now }) {
    const parts = split(path);
    const chain = ruleChain(rules, parts);
    for (const { node, vars, depth } of chain) {
      if (node && ".read" in node && evaluate(node[".read"], ctxFor({ auth, now, oldTree: tree, newTree: tree, parts: parts.slice(0, depth), vars }))) return true;
    }
    return false;
  }

  function writeAllowed(parts, { auth, now, oldTree, newTree }) {
    for (const { node, vars, depth } of ruleChain(rules, parts)) {
      if (node && ".write" in node && evaluate(node[".write"], ctxFor({ auth, now, oldTree, newTree, parts: parts.slice(0, depth), vars }))) return true;
    }
    return false;
  }

  function validates(parts, { auth, now, oldTree, newTree, ancestors }) {
    const chain = ruleChain(rules, parts);
    const ok = (node, vars, at) => {
      if (getAt(newTree, at) === null) return true; // deletes are not validated
      if (!node || !(".validate" in node)) return true;
      return evaluate(node[".validate"], ctxFor({ auth, now, oldTree, newTree, parts: at, vars }));
    };
    if (ancestors) {
      for (const { node, vars, depth } of chain.slice(0, -1)) if (depth < parts.length && !ok(node, vars, parts.slice(0, depth))) return false;
    }
    if (chain.length !== parts.length + 1) return true; // no rules this deep: nothing to validate
    const walk = (node, vars, at) => {
      if (!ok(node, vars, at)) return false;
      const v = getAt(newTree, at);
      if (!isObj(v)) return true;
      for (const k of Object.keys(v)) {
        const { node: cn, varName } = childRule(node, k);
        if (!walk(cn, varName ? { ...vars, [varName]: k } : vars, [...at, k])) return false;
      }
      return true;
    };
    const last = chain.at(-1);
    return walk(last.node, last.vars, parts);
  }

  function attempt(changes, { auth = null, now }, ancestors) {
    if (!Number.isFinite(now)) throw new TypeError("a write needs the server time `now`");
    const oldTree = tree;
    let newTree = clone(tree) ?? {};
    for (const [path, value] of changes) newTree = setAt(newTree, split(path), serverValues(value, now));
    for (const [path] of changes) {
      const parts = split(path);
      const env = { auth, now, oldTree, newTree, ancestors };
      if (!writeAllowed(parts, env) || !validates(parts, env)) return { ok: false, newTree };
    }
    return { ok: true, newTree };
  }

  function apply(changes, opts) {
    const strict = attempt(changes, opts, true);
    const loose = attempt(changes, opts, false);
    if (strict.ok !== loose.ok)
      throw new Error(`the rules' verdict depends on whether ancestor .validate rules run (${strict.ok ? "allowed" : "denied"} with them, ${loose.ok ? "allowed" : "denied"} without) for ${changes.map(([p]) => p).join(", ")}`);
    if (strict.ok) tree = strict.newTree;
    return strict.ok;
  }

  return {
    /** PUT: replace the value at `path` (null deletes). true when allowed. */
    set: (path, value, opts) => apply([[path, value]], opts),
    /** PATCH at the database root: {path: value}, all or nothing. */
    update: (patch, opts) => apply(Object.entries(patch), opts),
    /** GET permission at `path`. */
    canRead: (path, opts) => canRead(path, opts),
    /** The stored value at `path` (no rules: the console's view). */
    get: (path) => clone(getAt(tree, split(path))),
    /** Write without rules (the console). */
    admin: (path, value) => { tree = setAt(clone(tree) ?? {}, split(path), value); },
  };
}
