/* scripts/24_bundle_site.mjs and scripts/25_bundle_team.mjs — single-file
   bundles: no external request, and a rehearsal or demo copy says so. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { bundleSite, assertBundle, siteStyles, EXTERNAL_REQUEST, PAGES, TEAM_BUNDLE } from "../../scripts/24_bundle_site.mjs";
import { bundleTeam, transformModule, moduleOrder, DEMO_BANNER, ENTRY } from "../../scripts/25_bundle_team.mjs";
import { buildPages, REHEARSAL_TEXT, NAV } from "../../lib/site.js";
import { loadConfigs, paths } from "../../scripts/lib/io.js";

const cfg = loadConfigs();
const css = siteStyles(paths.site());
const read = (p) => readFileSync(join(paths.root, p), "utf8");
const noPool = (p) => (p === "generated/pool.js" ? false : existsSync(join(paths.root, p)));

test("the site bundle routes every page (the draft board included), rewrites links, and makes no external request", () => {
  const pages = buildPages({ cfg, now: "2026-12-04T12:00" });
  const { html, routes, rehearsal } = bundleSite(pages, css);
  assert.deepEqual(PAGES, NAV.map((n) => n.href));
  assert.equal(routes, NAV.length);
  assert.equal(rehearsal, false);
  assert.match(html, /data-route="draft\.html"/);
  assert.match(html, /href="#the-record\.html"/);
  assert.equal(TEAM_BUNDLE, "my-team.html");
  assert.match(html, /href="my-team\.html"/, "the My Team link points at its bundle");
  assert.doesNotMatch(html, /href="(?!my-team)[a-z0-9-]+\.html"/, "every page link is a hash route");
  assert.doesNotMatch(html, /\.\.\/team\//);
  assert.equal(EXTERNAL_REQUEST.exec(html), null);
  assert.match(html, /gdeltproject\.org/, "an outbound link is not a request");
  assert.match(html, /<h2 id="dc-h">Delegate count<\/h2>/);
  assert.match(html, /Early-state bonus: /, "the delegate count states the early-state bonus");
});

test("a rehearsal site keeps its banner in the bundle; dropping it is refused", () => {
  const pages = buildPages({ cfg, now: "2026-12-04T12:00", rehearsal: true });
  const { html, rehearsal } = bundleSite(pages, css);
  assert.equal(rehearsal, true);
  assert.ok(html.includes(REHEARSAL_TEXT));
  assert.match(html, /<title>Superdelegates \(REHEARSAL\)<\/title>/);
  assert.throws(() => assertBundle(html.replaceAll(REHEARSAL_TEXT, ""), { rehearsal: true }), /rehearsal banner/);
});

test("external requests are refused: remote stylesheets, fonts, scripts, images, @import", () => {
  for (const bad of [
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=X">',
    '<script src="https://cdn.example/x.js"></script>',
    '<img src="//cdn.example/x.png">',
    "<style>@import url(x.css);</style>",
    "<style>body{background:url('https://x.example/a.png')}</style>",
  ]) assert.throws(() => assertBundle(`<html>${bad}</html>`, { rehearsal: false }), /external request/, bad);
  assert.doesNotThrow(() => assertBundle('<a href="https://www.gdeltproject.org/">GDELT</a>', { rehearsal: false }));
});

test("the My Team bundle inlines the module graph (the scorer's waiver and trade modules), fills the run-time table, and forces DEMO with no live pool", () => {
  const order = moduleOrder(ENTRY, read);
  assert.equal(order[order.length - 1], ENTRY);
  for (const m of ["team/model.js", "team/firebase.js", "lib/waivers.js", "lib/trades.js", "lib/rosters.js", "lib/auction_draft.js", "lib/calendar.js", "lib/points.js", "lib/yaml.js", "lib/na.js", "lib/leaderboard.js", "lib/draft.js"]) assert.ok(order.includes(m), m);
  assert.ok(order.indexOf("lib/rosters.js") < order.indexOf("lib/waivers.js"), "dependencies first");
  assert.ok(!order.some((m) => m.startsWith("pledge/") || m === "lib/pledge.js"), "nothing from the Pledge Card");
  assert.ok(!order.some((m) => /lib\/(?:snake|swaps|feasibility)\.js$/.test(m)), "nothing from the retired snake draft or slots");
  const { html, demo, modules } = bundleTeam({ read, has: noPool });
  assert.equal(demo, true);
  assert.ok(modules.includes("team/demo-data.js"));
  assert.ok(html.includes("const DEMO_MODE = true; // forced"));
  assert.ok(html.includes(DEMO_BANNER));
  assert.match(html, /<title>DEMO · My Team · Superdelegates<\/title>/);
  assert.match(html, /"\.\.\/generated\/config\.js": __m_generated_config_js/);
  assert.match(html, /"\.\/demo-data\.js": __m_team_demo_data_js/);
  assert.ok(html.indexOf("const __BUNDLED") < html.indexOf("const __m_team_team_js"), "the table exists before team.js runs");
  assert.match(html, /TEAM_ID: __m_lib_rosters_js\.TEAM_ID/, "lib/waivers.js's re-export is resolved, not redeclared");
  assert.doesNotMatch(html, /<script type="module" src=/);
  assert.match(html, /href="superdelegates-site\.html"/, "the link back to The Floor points at the site bundle");
  assert.equal(EXTERNAL_REQUEST.exec(html), null);
  // The inlined script parses (a redeclared const or a stray export would throw here).
  const script = /<script type="module">\n([\s\S]*?)\n<\/script>/.exec(html)[1];
  assert.doesNotThrow(() => new Function(script), "the bundled script parses");
});

test("with a live pool the My Team bundle is not forced into demo mode", () => {
  const livePool = "export const POOL = {\"week\": 1, \"candidates\": []};\nexport default POOL;\n";
  const r = (p) => (p === "generated/pool.js" ? livePool : read(p));
  const has = (p) => p === "generated/pool.js" || existsSync(join(paths.root, p));
  const { html, demo } = bundleTeam({ read: r, has });
  assert.equal(demo, false);
  assert.ok(html.includes('const DEMO_MODE = params.has("demo");'));
  assert.match(html, /"\.\.\/generated\/pool\.js": __m_generated_pool_js/);
});

test("transformModule turns imports, exports and re-exports into a scope", () => {
  const out = transformModule("lib/x.js", 'import { a, b as c } from "./y.js";\nexport { a, b as d } from "./y.js";\nexport const k = 1;\nexport function f() { return a + c; }\nexport default k;\n');
  assert.match(out, /const \{ a, b: c \} = __m_lib_y_js;/);
  assert.match(out, /return \{ a: __m_lib_y_js\.a, d: __m_lib_y_js\.b, k, f \};/);
  assert.doesNotMatch(out, /^export/m);
  assert.throws(() => transformModule("lib/x.js", 'import * as y from "./y.js";'), /import form/);
  assert.throws(() => transformModule("lib/x.js", 'export * from "./y.js";'), /export form/);
});

test("npm run bundle:team builds My Team into the file the site bundle links to; bundle:pledge is only an alias for it", () => {
  const pkg = JSON.parse(readFileSync(paths.from("package.json"), "utf8"));
  assert.equal(pkg.scripts["bundle:team"], `node scripts/25_bundle_team.mjs dist/${TEAM_BUNDLE}`);
  assert.equal(pkg.scripts["bundle:pledge"], "npm run bundle:team");
  assert.ok(!existsSync(paths.from("scripts", "25_bundle_pledge.mjs")), "the old bundler is gone");
});
