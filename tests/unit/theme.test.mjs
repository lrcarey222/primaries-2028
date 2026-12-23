/* site/theme.css — the league's one CONVENTION theme, shared by the site and
   My Team: one token set, readable in light and dark, carried by both
   single-file bundles. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../../scripts/lib/io.js";
import { bundleSite, siteStyles } from "../../scripts/24_bundle_site.mjs";
import { bundleTeam } from "../../scripts/25_bundle_team.mjs";
import { buildPages, STYLESHEETS } from "../../lib/site.js";
import { loadConfigs } from "../../scripts/lib/io.js";

const read = (p) => readFileSync(join(paths.root, p), "utf8");
const THEME = read("site/theme.css");
const SITE = read("site/site.css");
const TEAM = read("team/styles.css");
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/** {name: value} for the custom properties declared directly in a block. */
function tokens(block) {
  const out = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
const blockAfter = (css, selector) => {
  const i = css.indexOf(selector);
  assert.notEqual(i, -1, `theme.css has ${selector}`);
  const open = css.indexOf("{", i);
  return css.slice(open + 1, css.indexOf("}", open));
};
const css = stripComments(THEME);
const LIGHT = tokens(blockAfter(css, ":root {"));
const DARK_MEDIA = tokens(blockAfter(css, ':root:not([data-theme="light"])'));
const DARK_FORCED = tokens(blockAfter(css, ':root[data-theme="dark"]'));
const DARK = { ...LIGHT, ...DARK_MEDIA };

const resolve = (set, name) => {
  let v = set[name];
  for (let i = 0; v && /^var\(/.test(v) && i < 5; i++) v = set[/^var\((--[\w-]+)/.exec(v)[1]]; // literal-ok: alias depth
  return v;
};
const lum = (hex) => {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255) // literal-ok: hex pairs
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); // literal-ok: sRGB transfer
  return 0.2126 * r + 0.7152 * g + 0.0722 * b; // literal-ok: WCAG relative luminance
};
const contrast = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05); // literal-ok: WCAG contrast ratio
};

test("the dark tokens are the same whether chosen by the OS or forced with data-theme", () => {
  assert.deepEqual(DARK_FORCED, DARK_MEDIA);
  for (const name of Object.keys(DARK_MEDIA)) assert.ok(name in LIGHT, `${name} has a light value too`);
});

test("one token set: the site and My Team stylesheets use theme tokens, never colour literals", () => {
  const literal = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i;
  for (const [name, text] of [["site/site.css", SITE], ["team/styles.css", TEAM]]) {
    const lines = stripComments(text).split("\n").filter((l) => literal.test(l));
    assert.deepEqual(lines, [], `${name}: colours belong in site/theme.css`);
  }
  const defined = new Set([...[THEME, SITE, TEAM].join("\n").matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  for (const [name, text] of [["site/theme.css", THEME], ["site/site.css", SITE], ["team/styles.css", TEAM]]) {
    for (const m of stripComments(text).matchAll(/var\((--[\w-]+)(\s*,)?/g)) {
      if (!m[2]) assert.ok(defined.has(m[1]), `${name}: var(${m[1]}) is never defined`);
    }
  }
});

test("no gold left over, and no font download", () => {
  for (const text of [THEME, SITE, TEAM]) {
    assert.doesNotMatch(stripComments(text), /gold/i);
    assert.doesNotMatch(text, /@font-face|@import|url\(\s*["']?(?:https?:)?\/\//i);
  }
});

test("WCAG AA: every text pairing reaches 4.5:1 in light and in dark", () => {
  const PAIRS = [
    ["--ink", "--paper"], ["--ink", "--surface"], ["--ink", "--surface-2"], ["--ink", "--code-bg"],
    ["--muted", "--paper"], ["--muted", "--surface"], ["--muted", "--surface-2"],
    ["--accent", "--paper"], ["--accent", "--surface"], ["--accent", "--surface-2"],
    ["--link", "--paper"], ["--link", "--surface"], ["--link", "--surface-2"], ["--link-hover", "--paper"],
    ["--party-d", "--paper"], ["--party-r", "--paper"],
    ["--action-ink", "--action-bg"], ["--action-ink", "--action-bg-hover"],
    ["--brand-ink", "--brand-bg"], ["--brand-muted", "--brand-bg"], ["--thead-ink", "--thead-bg"],
    ["--placard-ink", "--placard-bg"], ["--placard-d", "--placard-bg"], ["--placard-r", "--placard-bg"],
    ["--up", "--surface"], ["--down", "--surface"], ["--bad", "--surface"], ["--bad", "--paper"],
    ["--note-warn-ink", "--note-warn-bg"], ["--note-info-ink", "--note-info-bg"],
    ["--caution-ink", "--caution-bg"],
  ];
  const AA = 4.5; // literal-ok: WCAG 2 AA for body text
  const fails = [];
  for (const [mode, set] of [["light", LIGHT], ["dark", DARK]]) {
    for (const [fg, bg] of PAIRS) {
      const a = resolve(set, fg);
      const b = resolve(set, bg);
      assert.match(a ?? "", /^#[0-9a-f]{3,6}$/i, `${mode} ${fg} is a hex colour`);
      assert.match(b ?? "", /^#[0-9a-f]{3,6}$/i, `${mode} ${bg} is a hex colour`);
      const r = contrast(a, b);
      if (r < AA) fails.push(`${mode}: ${fg} ${a} on ${bg} ${b} = ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(fails, []);
});

test("the warnings stay off-theme: the caution colours are the same in light and dark", () => {
  for (const name of ["--caution-bg", "--caution-ink", "--caution-stripe"]) {
    assert.ok(LIGHT[name], name);
    assert.ok(!(name in DARK_MEDIA), `${name} must not change in dark mode`);
  }
  assert.match(css, /\.rehearsal-banner, \.banner\.demo \{/);
});

test("every page links the theme first, and the site bundle carries it", () => {
  assert.deepEqual([...STYLESHEETS], ["theme.css", "site.css"]);
  for (const s of STYLESHEETS) assert.ok(existsSync(paths.site(s)), s);
  const cfg = loadConfigs();
  const pages = buildPages({ cfg, now: "2026-12-04T12:00" });
  for (const [name, html] of Object.entries(pages)) {
    assert.match(html, /<link rel="stylesheet" href="theme\.css">\n<link rel="stylesheet" href="site\.css">/, name);
  }
  const { html } = bundleSite(pages, siteStyles(paths.site()));
  assert.ok(html.includes("--og-blue: #0a3161;"), "the theme's tokens are inlined");
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/);
});

test("My Team links the same theme, and its bundle inlines both stylesheets", () => {
  const index = read("team/index.html");
  assert.match(index, /<link rel="stylesheet" href="\.\.\/site\/theme\.css">\s*<link rel="stylesheet" href="styles\.css">/);
  const has = (p) => (p === "generated/pool.js" ? false : existsSync(join(paths.root, p)));
  const { html } = bundleTeam({ read, has });
  assert.ok(html.includes(THEME), "theme.css inlined verbatim");
  assert.ok(html.includes(TEAM), "styles.css inlined verbatim");
  assert.ok(html.indexOf(THEME) < html.indexOf(TEAM), "the theme comes first");
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/);
});

test("party placards always carry their letter: the site and My Team never mark a party by colour alone", () => {
  const pages = buildPages({ cfg: loadConfigs(), now: "2026-12-04T12:00" });
  let seen = 0;
  for (const html of Object.values(pages)) {
    for (const m of html.matchAll(/<span class="placard party-([DR])[^"]*"[^>]*>([^<]*)<\/span>/g)) {
      seen += 1;
      assert.equal(m[2], m[1], `a ${m[1]} placard reads ${m[2]}`);
    }
  }
  assert.ok(seen > 0, "the pre-season Floor has party placards");
  assert.match(read("team/team.js"), /h\("span", \{ class: `placard party party-\$\{p\}`, title: PARTY_NAMES\[p\] \?\? p \}, p\)/, "My Team's placard prints the party letter");
});
