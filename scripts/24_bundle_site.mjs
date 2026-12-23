#!/usr/bin/env node
/* ============================================================================
   24 — fold the built site into one self-contained HTML file.
   ----------------------------------------------------------------------------
   usage: node scripts/24_bundle_site.mjs <out.html> [--from=DIR]

   Reads the pages scripts/21_build_site.mjs wrote (site/ by default) rather
   than re-rendering them, so the bundle cannot drift from the real pages. The
   header, calendar strip and footer come from the first page; each page's
   <main> becomes a route behind a hash (#the-wire.html). An in-page anchor
   (#transactions-week-03, a ledger row id) opens the route that holds it.

   ASSERTIONS (the bundle refuses to be written otherwise):
     - no external request: no remote script, stylesheet, font, image or
       @import — the file must render offline and inside a sandboxed viewer;
     - a REHEARSAL site stays a rehearsal: if any source page carries
       data-rehearsal, the bundle carries the rehearsal banner and title, so a
       standalone copy can never be mistaken for the real league.
   The My Team link points at its own bundle (scripts/25_bundle_team.mjs),
   expected next to this file as my-team.html.

   The auction board's data block and script (site/draft.html on draft
   night) sit after the footer, outside <main>, so they stay out of the
   bundle: its draft route is the board's read-only first view. The Chair
   runs the live board from site/draft.html itself.
   ============================================================================ */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { paths, log, relative } from "./lib/io.js";
import { NAV, TEAM_HREF, REHEARSAL_TEXT, STYLESHEETS } from "../lib/site.js";

export const PAGES = NAV.map((n) => n.href);
export const TEAM_BUNDLE = "my-team.html";

/** Every stylesheet the pages link (the shared theme first), concatenated. */
export function siteStyles(dir) {
  return STYLESHEETS.map((s) => readFileSync(join(dir, s), "utf8")).join("\n");
}

/** Every way a page could make a network request on load. */
export const EXTERNAL_REQUEST = /<(?:script|img|iframe|audio|video|source|embed)\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\/|<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\/|@import\s|url\(\s*["']?(?:https?:)?\/\//i;

const grab = (html, tag) => {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(html);
  return m ? m[0] : "";
};

/**
 * Build the bundle from {filename: html} plus the stylesheets (siteStyles). Pure; throws if
 * an assertion fails.
 */
export function bundleSite(pages, css) {
  const names = PAGES.filter((p) => pages[p]);
  if (!names.length) throw new Error("no site pages to bundle — run `npm run site` first");
  const first = pages[names[0]];
  const rehearsal = Object.values(pages).some((h) => /data-rehearsal="true"/.test(h));
  const banner = /<div class="rehearsal-banner"[\s\S]*?<\/div>/.exec(first)?.[0] ?? "";
  const header = grab(first, "header");
  const strip = /<section class="strip"[\s\S]*?<\/section>/.exec(first)?.[0] ?? "";
  const footer = grab(first, "footer");
  const nav = header
    .replace(/href="([a-z0-9-]+\.html)"/g, 'href="#$1"')
    .replace(`href="${TEAM_HREF}"`, `href="${TEAM_BUNDLE}"`);
  const sections = names.map((f) => {
    const main = grab(pages[f], "main").replace(/^<main[^>]*>|<\/main>$/g, "")
      .replace(/href="([a-z0-9-]+\.html)(#[^"]*)?"/g, (_, p, h) => `href="#${h ? h.slice(1) : p}"`)
      .replaceAll(`href="${TEAM_HREF}"`, `href="${TEAM_BUNDLE}"`);
    return `<div class="route" data-route="${f}" hidden>\n${main}\n</div>`;
  }).join("\n");
  const title = rehearsal ? "Superdelegates (REHEARSAL)" : "Superdelegates";
  const html = `<!doctype html>
<html lang="en"${rehearsal ? ' data-rehearsal="true"' : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>
${css}
.route[hidden] { display: none !important; }
</style>
</head>
<body>
${banner}
${nav}
${strip}
<main id="main">
${sections}
</main>
${footer}
<script>
(function () {
  var routes = Array.prototype.slice.call(document.querySelectorAll(".route"));
  var links = Array.prototype.slice.call(document.querySelectorAll("header nav a, header h1 a"));
  function show(hash) {
    var name = hash || routes[0].getAttribute("data-route");
    var target = null;
    var route = routes.filter(function (r) { return r.getAttribute("data-route") === name; })[0];
    if (!route) {
      target = document.getElementById(name);
      route = target ? target.closest(".route") : null;
    }
    if (!route) route = routes[0];
    routes.forEach(function (r) { r.hidden = r !== route; });
    var current = route.getAttribute("data-route");
    links.forEach(function (a) {
      if ((a.getAttribute("href") || "").replace(/^#/, "") === current) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    if (target) {
      if (target.tagName === "DETAILS") target.open = true;
      var d = target.closest("details"); if (d) d.open = true;
      target.scrollIntoView();
    } else window.scrollTo(0, 0);
  }
  function fromHash() { show(decodeURIComponent((location.hash || "").slice(1))); }
  window.addEventListener("hashchange", fromHash);
  fromHash();
})();
</script>
</body>
</html>
`;
  assertBundle(html, { rehearsal });
  return { html, routes: names.length, rehearsal };
}

/** The bundle's two promises. Throws on a breach. */
export function assertBundle(html, { rehearsal }) {
  const ext = EXTERNAL_REQUEST.exec(html);
  if (ext) throw new Error(`the bundle would make an external request: ${ext[0].slice(0, 120)}`);
  if (rehearsal && !html.includes(REHEARSAL_TEXT))
    throw new Error("a rehearsal site must keep its rehearsal banner in the bundle");
}

function main() {
  const out = process.argv[2];
  if (!out || out.startsWith("--")) {
    log.error("usage: node scripts/24_bundle_site.mjs <out.html> [--from=DIR]");
    process.exit(2);
  }
  const from = process.argv.find((a) => a.startsWith("--from="))?.slice("--from=".length) ?? paths.site();
  const pages = {};
  for (const p of PAGES) {
    try {
      pages[p] = readFileSync(join(from, p), "utf8");
    } catch {
      /* a page that was never built is simply not routed */
    }
  }
  const css = siteStyles(from);
  const { html, routes, rehearsal } = bundleSite(pages, css);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, html);
  log.ok(`wrote ${relative(resolve(out))} — ${routes} routes, ${(html.length / 1024).toFixed(0)} KB${rehearsal ? " (REHEARSAL)" : ""}`);
}

if (process.argv[1]?.endsWith("24_bundle_site.mjs")) {
  try {
    main();
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
}
