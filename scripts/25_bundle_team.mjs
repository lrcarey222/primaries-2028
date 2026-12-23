#!/usr/bin/env node
/* ============================================================================
   25 — fold My Team into one self-contained HTML file.
   ----------------------------------------------------------------------------
   usage: node scripts/25_bundle_team.mjs <out.html> [--demo]

   team/index.html loads team/team.js, which imports team/model.js,
   team/firebase.js and, through them, lib/waivers.js, lib/trades.js,
   lib/rosters.js, lib/calendar.js, lib/points.js (and what they import), and,
   at run time, generated/config.js, state.js, pool.js and team/demo-data.js.
   Every one of those modules is inlined as a function scope in one
   <script type="module">; the run-time imports become lookups in a table of the
   inlined modules. Both stylesheets are inlined in order: site/theme.css (the
   league's shared CONVENTION theme, linked as ../site/theme.css) and
   team/styles.css.

   EXTERNAL REQUESTS: none from the markup (no remote script, stylesheet, font
   or image). From the code, ONLY team/firebase.js may touch the network, and
   only these hosts: identitytoolkit.googleapis.com, securetoken.googleapis.com
   (Firebase Auth's email-link sign-in) and the host of the configured
   firebase.web.databaseURL. assertTeamBundle() refuses a bundle with a network
   call anywhere else or a URL to any other host. The one URL exempted is the
   configured auth.continue_url, which is never fetched: it is the address the
   sign-in email links back to (this page).

   The claim list and trade terms are checked and written in the viewer's
   browser exactly as on the live page: the same lib/waivers.js and
   lib/trades.js bytes are inlined.

   DEMO / STANDALONE ASSERTION. A bundle carries the league as it stood when it
   was built. When there is no sealed price lock yet (generated/pool.js absent
   or POOL null), or with --demo, the bundle is FORCED into demo mode: fictional
   ZZ teams and candidates and the DEMO banner, so a copy floating around can
   never be mistaken for the live page. The script refuses to write a bundle
   whose demo state and banner disagree.
   ============================================================================ */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { paths, log, relative } from "./lib/io.js";
import { EXTERNAL_REQUEST } from "./24_bundle_site.mjs";
import { AUTH_HOST, TOKEN_HOST } from "../team/firebase.js";

const ROOT = paths.root;
export const ENTRY = "team/team.js";
export const PAGE = "team/index.html";
export const DEMO_BANNER = "DEMO — fictional teams, candidates and prices. Nothing you do here is sent to the league.";
const DEMO_LINE = 'const DEMO_MODE = params.has("demo");';
const IMPORT_LINE = "return await import(path);";
const SCRIPT_TAG = '<script type="module" src="team.js"></script>';
const RUNTIME = ["generated/config.js", "generated/pool.js", "generated/state.js", "team/demo-data.js"];

const joinRel = (from, spec) => {
  const parts = dirname(from).split("/").filter((x) => x && x !== ".");
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
};
const slug = (p) => `__m_${p.replace(/[^a-z0-9]+/gi, "_")}`;

/* `import {a, b as c} from "./x.js";` and `export {a, b} from "./x.js";` */
const IMPORT_FROM = /^import\s*\{([^}]*)\}\s*from\s*"(\.[^"]+)";?/gm;
const EXPORT_FROM = /^export\s*\{([^}]*)\}\s*from\s*"(\.[^"]+)";?/gm;

/** Static import graph from an entry, dependencies first. */
export function moduleOrder(entry, read) {
  const seen = new Set();
  const order = [];
  const walk = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    const src = read(p);
    for (const m of src.matchAll(IMPORT_FROM)) walk(joinRel(p, m[2]));
    for (const m of src.matchAll(EXPORT_FROM)) walk(joinRel(p, m[2]));
    order.push(p);
  };
  walk(entry);
  return order;
}

const bindings = (names) => names.split(",").map((n) => n.trim()).filter(Boolean);

/**
 * One ES module as a function scope returning its exports. A re-export
 * (`export {a} from "./x.js"`) becomes an entry of the returned object read
 * from the inlined module, so it never collides with an import of the same name.
 */
export function transformModule(p, src) {
  const exported = [];
  let out = src.replace(EXPORT_FROM, (_, names, spec) => {
    for (const n of bindings(names)) {
      const [from, as] = n.split(/\s+as\s+/).map((x) => x.trim());
      exported.push(`${as ?? from}: ${slug(joinRel(p, spec))}.${from}`);
    }
    return "";
  });
  out = out.replace(IMPORT_FROM, (_, names, spec) => {
    const bound = bindings(names).map((n) => n.replace(/\s+as\s+/, ": "));
    return `const { ${bound.join(", ")} } = ${slug(joinRel(p, spec))};`;
  });
  if (/^import\s/m.test(out)) throw new Error(`${p}: an import form the bundler does not handle`);
  if (/^export\s*(?:\*|\{)/m.test(out)) throw new Error(`${p}: an export form the bundler does not handle`);
  for (const m of out.matchAll(/^export\s+(?:async\s+)?(?:const|let|function|class)\s+(\w+)/gm)) exported.push(m[1]);
  out = out.replace(/^export\s+default\s+[^;]+;?\s*$/gm, "");
  out = out.replace(/^export\s+/gm, "");
  return `const ${slug(p)} = (() => {
${out}
return { ${exported.join(", ")} };
})();`;
}

/** CONFIG.firebase from the text of generated/config.js (null when absent or unreadable). */
export function firebaseFromConfigText(text) {
  const m = /export const CONFIG = (\{[\s\S]*?\n\});\n/.exec(String(text ?? ""));
  if (!m) return null;
  try {
    return JSON.parse(m[1]).firebase ?? null;
  } catch {
    return null;
  }
}

/** The hosts My Team may call for a given CONFIG.firebase: Auth, token refresh, the database. */
export function allowedHostsFor(firebase) {
  const hosts = [AUTH_HOST, TOKEN_HOST];
  const url = firebase?.web?.databaseURL;
  if (url) hosts.push(new URL(url).host);
  return hosts;
}

/* Network primitives. Only the Firebase client module may use them. */
const NETWORK_CALL = /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\bnew\s+Worker\b|\bimportScripts\b/;
const FIREBASE_SCOPE = /const __m_team_firebase_js = \(\(\) => \{[\s\S]*?\nreturn \{[^}]*\};\n\}\)\(\);/;
const URL_HOST = /\b(?:https?|wss?):\/\/([A-Za-z0-9.-]+)/g;

/**
 * The network allowlist: no request primitive outside team/firebase.js's
 * scope, and no URL to a host outside `allowedHosts` anywhere in the script.
 * @returns {string[]} problems (empty when the bundle is clean)
 */
export function networkProblems(html, { allowedHosts, continueUrl = null }) {
  const problems = [];
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
  const outside = scripts.replace(FIREBASE_SCOPE, "");
  const call = NETWORK_CALL.exec(outside);
  if (call) problems.push(`a network call outside team/firebase.js: ${call[0]}`);
  const scan = continueUrl ? scripts.split(continueUrl).join("") : scripts;
  const allowed = new Set(allowedHosts);
  for (const m of scan.matchAll(URL_HOST)) {
    if (!allowed.has(m[1])) problems.push(`a URL to a host that is not allowed: ${m[0]}`);
  }
  return [...new Set(problems)];
}

/**
 * Build the bundle. Pure apart from the `read` / `has` callbacks.
 * @returns {{html, demo, modules: string[], allowedHosts}}
 */
export function bundleTeam({ read, has, forceDemo = false }) {
  const runtime = RUNTIME.filter(has);
  const poolText = has("generated/pool.js") ? read("generated/pool.js") : null;
  const poolNull = !poolText || /export const POOL = null;/.test(poolText);
  const demo = forceDemo || poolNull;

  const order = moduleOrder(ENTRY, read);
  const early = runtime.filter((p) => !order.includes(p));
  const transform = (p) => {
    let src = read(p);
    if (p === ENTRY) {
      if (!src.includes(IMPORT_LINE)) throw new Error(`${ENTRY}: optionalImport changed; update the bundler`);
      src = src.replace(IMPORT_LINE, "return __BUNDLED[path] ?? null;");
      if (demo) {
        if (!src.includes(DEMO_LINE)) throw new Error(`${ENTRY}: the DEMO_MODE line changed; update the bundler`);
        src = src.replace(DEMO_LINE, "const DEMO_MODE = true; // forced: standalone bundle with no live pool");
      }
    }
    return transformModule(p, src);
  };
  // The run-time table (the specifiers team.js passes to optionalImport) is
  // filled BEFORE team.js's scope runs, because its boot() reads it at once.
  const table = runtime.map((p) => `  ${JSON.stringify(p.startsWith("team/") ? `./${p.slice("team/".length)}` : `../${p}`)}: ${slug(p)}`).join(",\n");
  const script = [
    ...early.map(transform),
    `const __BUNDLED = {\n${table}\n};`,
    ...order.map(transform),
  ].join("\n\n");
  const all = [...early, ...order];

  let html = read(PAGE);
  // Every stylesheet the page links (../site/theme.css, the league's shared
  // CONVENTION theme, then styles.css) is inlined in place, in order.
  html = html.replace(/<link rel="stylesheet" href="([^":]+\.css)">/g, (_, href) => `<style>\n${read(joinRel(PAGE, href))}\n</style>`);
  if (!html.includes(SCRIPT_TAG)) throw new Error(`${PAGE}: the script tag changed; update the bundler`);
  html = html.replace(SCRIPT_TAG, () => `<script type="module">\n${script}\n</script>`);
  // The link back to The Floor points at the site's own bundle, expected next to this one.
  html = html.replace('href="../site/index.html"', 'href="superdelegates-site.html"');
  html = html.replace(/<title>([^<]*)<\/title>/, (_, t) => `<title>${demo ? "DEMO · " : ""}${t}</title>`);
  const firebase = firebaseFromConfigText(has("generated/config.js") ? read("generated/config.js") : null);
  const allowedHosts = allowedHostsFor(firebase);
  assertTeamBundle(html, { demo, allowedHosts, continueUrl: firebase?.auth?.continue_url ?? null });
  return { html, demo, modules: all, allowedHosts };
}

export function assertTeamBundle(html, { demo, allowedHosts = allowedHostsFor(null), continueUrl = null }) {
  const ext = EXTERNAL_REQUEST.exec(html);
  if (ext) throw new Error(`the bundle would make an external request: ${ext[0].slice(0, 120)}`);
  const net = networkProblems(html, { allowedHosts, continueUrl });
  if (net.length) throw new Error(`the bundle would make an external request: ${net.join("; ")}`);
  if (/\bimport\s*\(|^\s*import\s/m.test(html.replace(/<style>[\s\S]*?<\/style>/g, ""))) throw new Error("an import survived bundling");
  if (/<link\b[^>]*\brel="stylesheet"/i.test(html)) throw new Error("a stylesheet link survived bundling: it would not resolve next to the bundle");
  const forced = html.includes("const DEMO_MODE = true; // forced");
  if (demo !== forced) throw new Error(`demo state disagrees: expected demo=${demo}`);
  if (demo && !html.includes(DEMO_BANNER)) throw new Error("a demo bundle must carry the DEMO banner");
}

export function main(argv = process.argv.slice(2), { script = "25_bundle_team.mjs" } = {}) {
  const out = argv[0];
  if (!out || out.startsWith("--")) {
    log.error(`usage: node scripts/${script} <out.html> [--demo]`);
    process.exit(2);
  }
  const read = (p) => readFileSync(join(ROOT, p), "utf8");
  const has = (p) => existsSync(join(ROOT, p));
  const { html, demo, modules, allowedHosts } = bundleTeam({ read, has, forceDemo: argv.includes("--demo") });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, html);
  log.ok(`wrote ${relative(resolve(out))} — ${modules.length} modules, ${(html.length / 1024).toFixed(0)} KB${demo ? " (DEMO: no live pool)" : ""}`);
  log.info(`  network allowlist: ${allowedHosts.join(", ")}`);
}

if (process.argv[1]?.endsWith("25_bundle_team.mjs")) {
  try {
    main();
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
}
