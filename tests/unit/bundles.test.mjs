/* scripts/24_bundle_site.mjs and scripts/25_bundle_pledge.mjs — single-file
   bundles: no external request, and a rehearsal/demo copy says so. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { bundleSite, assertBundle, siteStyles, EXTERNAL_REQUEST } from "../../scripts/24_bundle_site.mjs";
import { bundlePledge, transformModule, moduleOrder, DEMO_BANNER } from "../../scripts/25_bundle_pledge.mjs";
import { buildPages, REHEARSAL_TEXT } from "../../lib/site.js";
import { buildBallots } from "../../lib/calendar.js";
import { loadConfigs, paths } from "../../scripts/lib/io.js";

const cfg = loadConfigs();
const ballots = buildBallots(cfg.league.calendar);
const css = siteStyles(paths.site());
const read = (p) => readFileSync(join(paths.root, p), "utf8");

test("the site bundle routes every page, rewrites links, and makes no external request", () => {
  const pages = buildPages({ cfg, ballots, now: "2026-11-29T12:00" });
  const { html, routes, rehearsal } = bundleSite(pages, css);
  assert.equal(routes, 5);
  assert.equal(rehearsal, false);
  assert.match(html, /data-route="the-wire\.html"/);
  assert.match(html, /href="#the-record\.html"/);
  assert.match(html, /href="pledge-card\.html"/, "the Pledge Card link points at its bundle");
  assert.doesNotMatch(html, /href="(?!pledge-card)[a-z0-9-]+\.html"/, "every page link is a hash route");
  assert.equal(EXTERNAL_REQUEST.exec(html), null);
  assert.match(html, /gdeltproject\.org/, "an outbound link is not a request");
});

test("a rehearsal site keeps its banner in the bundle; dropping it is refused", () => {
  const pages = buildPages({ cfg, ballots, now: "2026-11-29T12:00", rehearsal: true });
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

test("the pledge bundle inlines the module graph, fills the run-time table, and forces DEMO with no live pool", () => {
  const order = moduleOrder("pledge/pledge.js", read);
  assert.equal(order[order.length - 1], "pledge/pledge.js");
  for (const m of ["lib/pledge.js", "lib/calendar.js", "lib/yaml.js", "lib/na.js", "lib/feasibility.js", "lib/hold_window.js", "lib/dividends.js"]) assert.ok(order.includes(m), m);
  assert.ok(order.indexOf("lib/dividends.js") < order.indexOf("lib/hold_window.js"), "the scorer's hold rule is inlined before the Pledge Card's view of it");
  const has = (p) => (p === "generated/pool.js" ? false : existsSync(join(paths.root, p)));
  const { html, demo } = bundlePledge({ read, has });
  assert.equal(demo, true);
  assert.ok(html.includes("const DEMO_MODE = true; // forced"));
  assert.ok(html.includes(DEMO_BANNER));
  assert.match(html, /"\.\.\/generated\/config\.js": __m_generated_config_js/);
  assert.ok(html.indexOf("const __BUNDLED") < html.indexOf("const __m_pledge_pledge_js"), "the table exists before pledge.js runs");
  assert.doesNotMatch(html, /<script type="module" src=/);
  assert.equal(EXTERNAL_REQUEST.exec(html), null);
  assert.match(html, /<h3 id="dividends-h">Delegate dividends<\/h3>/, "the delegate dividends panel is in the bundle");
  assert.match(html, /const __m_lib_hold_window_js = /);
  // The early-state bonus: its wording module is inlined after the hold window
  // it reads the sweep from, and the panel has a line for it.
  assert.ok(order.includes("lib/early_state.js"));
  assert.ok(order.indexOf("lib/hold_window.js") < order.indexOf("lib/early_state.js"));
  assert.match(html, /const __m_lib_early_state_js = /);
  assert.match(html, /<p class="help early-line" id="early-line" hidden><\/p>/);
  assert.match(html, /\.window \.placard\.early \{/, "the Early state placard's style is inlined");
});

test("the site bundle carries the Delegate count panel", () => {
  const pages = buildPages({ cfg, ballots, now: "2026-11-29T12:00" });
  const { html } = bundleSite(pages, css);
  assert.match(html, /<h2 id="dc-h">Delegate count<\/h2>/);
  assert.match(html, /Early-state bonus: /, "the panel states the early-state bonus");
  assert.match(html, /\.badge\.early \{/, "the Early state placard's style is inlined");
  assert.equal(EXTERNAL_REQUEST.exec(html), null);
});

test("with a live pool the pledge bundle is not forced into demo mode", () => {
  const livePool = "export const POOL = {\"ballot\": 1, \"candidates\": []};\nexport default POOL;\n";
  const r = (p) => (p === "generated/pool.js" ? livePool : read(p));
  const has = (p) => p === "generated/pool.js" || existsSync(join(paths.root, p));
  const { html, demo } = bundlePledge({ read: r, has });
  assert.equal(demo, false);
  assert.ok(html.includes('const DEMO_MODE = params.has("demo");'));
  assert.match(html, /"\.\.\/generated\/pool\.js": __m_generated_pool_js/);
});

test("transformModule turns imports and exports into a scope", () => {
  const out = transformModule("lib/x.js", 'import { a, b as c } from "./y.js";\nexport const k = 1;\nexport function f() { return a + c; }\nexport default k;\n');
  assert.match(out, /const \{ a, b: c \} = __m_lib_y_js;/);
  assert.match(out, /return \{ k, f \};/);
  assert.doesNotMatch(out, /export/);
  assert.throws(() => transformModule("lib/x.js", 'import * as y from "./y.js";'), /import form/);
});
