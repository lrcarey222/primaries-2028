/* The auction board (site/draft.html, docs/design.md section 5): its view and
   entry checks (lib/auction_board.js, on lib/auction_draft.js), the board's
   data and script as scripts/21_build_site.mjs writes them on draft night
   (site/auction.js inlined with its lib/ modules), the read-only board before
   the pool lock and after lock 0, and the site bundle. Fictional ZZ ids only;
   the board's behaviour in a browser is checked by hand (see the report). */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { draftBoard, replayDraft, renderDraftLog, maxBid, auctionPool, emptyDraft } from "../../lib/auction_draft.js";
import {
  boardFor, nextEntry, checkEntry, appendEntry, undoEntry, exportText, bidsOn, wholeDollars, centsText,
  statusHtml, orderHtml, teamsHtml, salesHtml, availableHtml, problemsHtml, candidateOptions, teamOptions, MAX_BID_REASON,
} from "../../lib/auction_board.js";
import { buildPages, siteModel, auctionData } from "../../lib/site.js";
import { loadConfigs, paths } from "../../scripts/lib/io.js";
import { buildSite, loadSiteInputs, auctionScript, AUCTION_ENTRY } from "../../scripts/21_build_site.mjs";
import { bundleSite, siteStyles, EXTERNAL_REQUEST } from "../../scripts/24_bundle_site.mjs";
import { moduleOrder } from "../../scripts/25_bundle_team.mjs";
import { findCandidateIds, findPercentLiterals, stripComments } from "./scan-helpers.mjs";
import { buildDraftNight, TEAMS, TEAM_NAMES, RULES, BID, CFG } from "./site-league.mjs";

const cfg = loadConfigs();
const read = (p) => readFileSync(join(paths.root, p), "utf8");
const UP_TO = 9; // the board mid-draft: nine entries recorded

let N;
let OUT;
let page;
let DATA;
before(() => {
  N = buildDraftNight({ upTo: UP_TO, labels: { "D-ZZKILO": "Zz Kilo </script><b>" } });
  OUT = mkdtempSync(join(tmpdir(), "sd-board-out-"));
  buildSite({ cfg, leagueDir: N.dir, statePath: join(N.root, "no-state.js"), wirePath: join(N.root, "no-wire.js"), outDir: OUT, now: "2027-01-05T20:30" });
  page = readFileSync(join(OUT, "draft.html"), "utf8");
  DATA = JSON.parse(/<script type="application\/json" id="auction-data">([\s\S]*?)<\/script>/.exec(page)[1]);
});
after(() => {
  N?.cleanup();
  if (OUT) rmSync(OUT, { recursive: true, force: true });
});

/* ------------------------------------------------------------ the page 21 writes on draft night */

test("draft night: draft.html carries the board's data (the sealed pool with minimum bids, the register, the rules and budget from config, the committed draft)", () => {
  const model = siteModel({ ...loadSiteInputs({ cfg, leagueDir: N.dir, statePath: join(N.root, "no-state.js"), wirePath: join(N.root, "no-wire.js") }), now: "2027-01-05T20:30", builtAt: "2027-01-05T20:30" });
  assert.deepEqual(DATA, auctionData(model));
  assert.deepEqual(DATA.pool, auctionPool(N.draftLock, BID).map((c) => ({ ...c })), "every eligible candidate with its sealed min_bid");
  assert.ok(DATA.pool.every((c) => c.min_bid === N.draftLock.candidates[c.id].min_bid));
  assert.deepEqual(DATA.teams, TEAMS.map((id) => ({ id, name: TEAM_NAMES[id] })));
  assert.deepEqual(DATA.rules, RULES);
  assert.equal(DATA.budget, cfg.scoring.draft.budget);
  assert.equal(DATA.floor, cfg.scoring.draft.min_bid_floor);
  assert.equal(DATA.note, cfg.scoring.draft.note);
  assert.deepEqual(DATA.limits, { min: cfg.league.teams.min, max: cfg.league.teams.max });
  assert.equal(DATA.defaultSeed, N.poolSha, "the order is seeded by the pool lock's sha256");
  assert.equal(DATA.frozen, false, "no lock 0 yet: the board is live");
  assert.equal(DATA.draft.nominations.length, UP_TO);
  assert.match(DATA.storageKey, /^superdelegates\.auction\.[0-9a-f]{12}$/);
  assert.ok(!page.includes("</script><b>"), "a label cannot close the data block");
  assert.equal(DATA.pool.find((c) => c.id === "D-ZZKILO").label, "Zz Kilo </script><b>", "and it survives as data");
});

test("draft night: the board's one script is site/auction.js with its lib/ modules inlined; it parses, imports nothing and requests nothing", () => {
  assert.equal(AUCTION_ENTRY, "site/auction.js");
  const order = moduleOrder(AUCTION_ENTRY, read);
  for (const m of ["lib/auction_draft.js", "lib/auction_board.js", "lib/draft.js", "lib/yaml.js", "lib/na.js"]) assert.ok(order.includes(m), m);
  assert.equal(order[order.length - 1], AUCTION_ENTRY);
  const scripts = [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.deepEqual(scripts.map((m) => m[1].trim()), ['type="application/json" id="auction-data"', 'type="module"'], "the data block, then the script; nothing else");
  const code = scripts[1][2];
  assert.equal(code.trim(), auctionScript().trim());
  assert.doesNotThrow(() => new Function(code), "the inlined script parses");
  assert.doesNotMatch(code, /^\s*import\s|\bimport\s*\(/m, "every import was inlined");
  assert.doesNotMatch(stripComments(code), /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/, "no network");
  assert.equal(EXTERNAL_REQUEST.exec(page), null);
  assert.ok(page.indexOf("</footer>") < page.indexOf('<script type="application/json"'), "the scripts come after the page, outside <main>");
});

test("draft night: the controls and the export panel are on the page, hidden until the script runs (with no script the board is read-only)", () => {
  for (const id of ["ab-form", "ab-candidate", "ab-opening", "ab-team", "ab-price", "ab-auto", "ab-check", "ab-sell", "ab-pass", "ab-auto-fill", "ab-undo", "ab-export", "ab-held", "ab-download", "ab-copy", "ab-discard", "ab-storage", "ab-yaml", "ab-problems", "ab-status", "ab-order", "ab-teams", "ab-sales", "ab-available"]) {
    assert.ok(page.includes(`id="${id}"`), id);
  }
  assert.match(page, /<form id="ab-form" class="auction-form" hidden>/);
  assert.match(page, /<section id="ab-export" class="auction-export" aria-labelledby="ax-h" hidden>/);
  // Every element site/auction.js looks up exists on the page.
  const wanted = new Set([...read(AUCTION_ENTRY).matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
  const ids = new Set([...page.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...wanted].filter((id) => !ids.has(id)), []);
  // The first view is the replay of the committed draft.
  const board = boardFor(DATA, DATA.draft);
  assert.ok(page.includes(statusHtml(board, DATA)));
  assert.ok(page.includes(teamsHtml(board, DATA)));
  assert.ok(page.includes(salesHtml(board, DATA)));
  assert.ok(page.includes(availableHtml(board, DATA)));
  assert.match(page, /<strong>Draft sheet:<\/strong>/);
});

test("the site bundle keeps the auction board's route read-only: its script stays out, and the bundle still makes no request", () => {
  const pages = Object.fromEntries(["index.html", "draft.html", "the-wire.html", "floor-report.html", "the-record.html", "rules.html"].map((p) => [p, readFileSync(join(OUT, p), "utf8")]));
  const { html } = bundleSite(pages, siteStyles(paths.site()));
  assert.match(html, /data-route="draft\.html"/);
  assert.ok(html.includes('id="ab-status"'), "the board's first view is in the bundle");
  assert.doesNotMatch(html, /id="auction-data"|__m_site_auction_js/, "but not its data or script");
  assert.equal(EXTERNAL_REQUEST.exec(html), null);
});

test("no script on the board before the pool lock, after lock 0, or when 06 --board renders it", () => {
  const pre = buildPages({ cfg, now: "2026-12-04T12:00", auctionScript: "/* x */" })["draft.html"];
  assert.doesNotMatch(pre, /<script/, "no pool lock: nothing to run");
  const inputs = loadSiteInputs({ cfg, leagueDir: N.dir, statePath: join(N.root, "no-state.js"), wirePath: join(N.root, "no-wire.js") });
  const frozen = buildPages({ ...inputs, locks: { 0: { meta: { k: 0 }, candidates: {} } }, now: "2027-01-09T12:00", auctionScript: "/* x */" })["draft.html"];
  assert.doesNotMatch(frozen, /<script|id="ab-form"/, "lock 0 sealed: the draft is the record");
  assert.match(frozen, /Lock 0 has frozen the draft/);
  const noScript = buildPages({ ...inputs, now: "2027-01-05T20:30" })["draft.html"];
  assert.doesNotMatch(noScript, /<script|id="ab-form"/, "built without the script: read-only");
  assert.match(noScript, /Read-only: the Chair records the auction on the live board/);
});

/* ------------------------------------------------------------ lib/auction_board.js */

test("boardFor is lib/auction_draft.js draftBoard on the embedded data; the absent-manager rule and the max bids come with it", () => {
  const board = boardFor(DATA, DATA.draft);
  const direct = draftBoard({
    draft: DATA.draft, pool: DATA.pool, teams: TEAMS, rules: RULES, budget: BID.budget, defaultSeed: N.poolSha,
    limits: cfg.league.teams, names: TEAM_NAMES, note: cfg.scoring.draft.note,
  });
  assert.deepEqual(board, direct);
  assert.deepEqual(board.errors, []);
  assert.equal(board.log.length, UP_TO);
  assert.ok(board.next, "mid-draft");
});

test("checkEntry: the next sale as the Chair types it is checked by replaying the draft with it; illegal entries are refused with the reason", () => {
  const board = boardFor(DATA, DATA.draft);
  const { nominator } = board.next;
  const c = board.available[0];
  const mine = bidsOn(board, RULES, c.id).find((b) => b.team === nominator);
  const sale = (f) => nextEntry(board, { candidate: c.id, team: nominator, price: String(c.min_bid), ...f });
  const ok = checkEntry(DATA, DATA.draft, sale({}));
  assert.equal(ok.ok, true, ok.problems.join("; "));
  assert.deepEqual(sale({ opening: "$" + c.min_bid, auto: true, note: " fictional " }), { n: board.next.n, nominator, candidate: c.id, opening: c.min_bid, team: nominator, price: c.min_bid, auto: true, note: "fictional" });
  assert.equal(ok.board.sales.length, board.sales.length + 1, "the board after the sale");
  const below = checkEntry(DATA, DATA.draft, sale({ price: String(c.min_bid - 1) }));
  assert.equal(below.ok, false);
  assert.ok(below.problems.some((p) => p.includes(`below ${c.id}'s minimum bid $${c.min_bid}`)), below.problems.join("; "));
  const over = checkEntry(DATA, DATA.draft, sale({ price: String(mine.max + 1) }));
  assert.equal(over.ok, false);
  assert.ok(over.problems.some((p) => p.includes(`maximum bid on ${c.id} is $${mine.max}`)), over.problems.join("; "));
  const sold = board.sales[0].candidate;
  assert.ok(checkEntry(DATA, DATA.draft, nextEntry(board, { candidate: sold, team: nominator, price: "50" })).problems.some((p) => p.includes("already been sold")));
  const opening = checkEntry(DATA, DATA.draft, sale({ opening: String(c.min_bid + 1) }));
  assert.ok(opening.problems.some((p) => p.includes(`below the opening bid $${c.min_bid + 1}`)));
  assert.deepEqual(checkEntry(DATA, DATA.draft, sale({ price: "" })).problems, ["enter the winning bid"]);
  assert.deepEqual(checkEntry(DATA, DATA.draft, sale({ price: "12.5" })).problems, ['the price "12.5" is not a whole number of dollars']);
  assert.deepEqual(checkEntry(DATA, DATA.draft, nextEntry(board, { team: nominator, price: "3" })).problems, ["choose the candidate sold"]);
  assert.equal(wholeDollars(" $7 "), 7);
  assert.equal(wholeDollars(""), null);
});

test("checkEntry: a team still lacking a party may not pass; an auto entry that is not the rule's choice is a warning, not a refusal", () => {
  // At the start every team lacks both parties: the first nominator must nominate.
  const empty = { ...DATA.draft, nominations: [] };
  const start = boardFor(DATA, empty);
  assert.equal(start.next.must_nominate, true);
  const pass = checkEntry(DATA, empty, nextEntry(start, { pass: true }));
  assert.equal(pass.ok, false);
  assert.match(pass.problems.join(), /may not pass while it lacks D and R: it must nominate/);
  const auto = start.next.auto;
  const other = start.available.find((x) => x.id !== auto.candidate && x.party === start.available.find((y) => y.id === auto.candidate).party);
  const r = checkEntry(DATA, empty, nextEntry(start, { candidate: other.id, team: start.next.nominator, price: String(other.min_bid), auto: true }));
  assert.equal(r.ok, true);
  assert.match(r.after.join(), new RegExp(`is marked auto, but the absent-manager rule nominates ${auto.candidate}`));
});

test("recording, undoing and exporting: the export is league/draft.yml's canonical text and replays to the same board", () => {
  let draft = DATA.draft;
  const before = boardFor(DATA, draft);
  const c = before.available[before.available.length - 1];
  const entry = nextEntry(before, { candidate: c.id, team: before.next.nominator, price: String(c.min_bid) });
  draft = appendEntry(draft, entry);
  assert.equal(draft.nominations.length, UP_TO + 1);
  assert.equal(DATA.draft.nominations.length, UP_TO, "appendEntry never mutates");
  const text = exportText(draft, { heldOn: "2027-01-05T21:15" });
  assert.equal(text, renderDraftLog({ ...draft, held_on: "2027-01-05T21:15" }));
  const parsed = yaml.load(text);
  assert.equal(parsed.held_on, "2027-01-05T21:15");
  const replay = replayDraft({ draft: parsed, pool: DATA.pool, teams: TEAMS, rules: RULES, budget: BID.budget, defaultSeed: N.poolSha, limits: cfg.league.teams });
  assert.deepEqual(replay.errors, []);
  assert.deepEqual(replay.sales, boardFor(DATA, draft).sales, "the file replays to what the board showed");
  assert.equal(exportText(draft), renderDraftLog(draft), "held_on as recorded when not given");
  assert.deepEqual(undoEntry(draft).nominations, DATA.draft.nominations);
  assert.deepEqual(undoEntry(emptyDraft()).nominations, []);
  // The whole fixture auction, entered entry by entry, ends the draft.
  let all = { ...DATA.draft, nominations: [] };
  for (const e of N.auction.draft.nominations) {
    const r = checkEntry(DATA, all, e);
    assert.equal(r.ok, true, `entry ${e.n}: ${r.problems.join("; ")}`);
    all = appendEntry(all, e);
  }
  const end = boardFor(DATA, all);
  assert.equal(end.ended, true);
  assert.equal(end.complete, true);
  assert.deepEqual(checkEntry(DATA, all, nextEntry(end, { pass: true })).problems, ["the draft has ended: nothing more can be recorded"]);
});

test("bidsOn: every team's maximum bid on the candidate on the block (lib/auction_draft.js maxBid), with the reason when the rules stop it", () => {
  const board = boardFor(DATA, DATA.draft);
  const c = board.available[0];
  const rosters = board.teams.map((t) => t.roster.map((x) => x.candidate));
  for (const b of bidsOn(board, RULES, c.id)) {
    const t = board.teams.find((x) => x.team === b.team);
    assert.deepEqual(b, { team: b.team, ...maxBid({ roster: rosters[board.teams.indexOf(t)], cash: t.cash, c, available: board.available, rosters, rules: RULES }) });
  }
  assert.deepEqual(bidsOn(board, RULES, "D-ZZNOBODY"), []);
  // A full roster cannot bid.
  const tiny = { ...DATA, rules: { ...RULES, max: RULES.parties.length } };
  let draft = { ...DATA.draft, nominations: [] };
  let b = boardFor(tiny, draft);
  while (!b.teams.some((t) => t.full)) {
    draft = appendEntry(draft, nextEntry(b, { candidate: b.next.auto.candidate, team: b.next.nominator, price: String(b.next.auto.opening) }));
    b = boardFor(tiny, draft);
    assert.deepEqual(b.errors, []);
  }
  const full = b.teams.find((t) => t.full);
  assert.deepEqual(bidsOn(b, tiny.rules, b.available[0].id).find((x) => x.team === full.team), { team: full.team, max: 0, set_aside: 0, reason: "full" });
  assert.equal(MAX_BID_REASON.full, "roster full");
});

test("the board's regions: whose turn, the order, each team's cash, count, needs and max bid, the sales, the unsold with minimum bids — every figure from the data", () => {
  const board = boardFor(DATA, DATA.draft);
  const status = statusHtml(board, DATA);
  assert.ok(status.includes(`Nomination ${board.next.n}`));
  assert.ok(status.includes(TEAM_NAMES[board.next.nominator]));
  assert.match(orderHtml(board), /aria-current="step"/);
  const block = board.available[0];
  const teams = teamsHtml(board, DATA, { block: block.id });
  assert.ok(teams.includes(`Max bid on ${block.label}`));
  for (const b of bidsOn(board, RULES, block.id)) assert.ok(teams.includes(`$${b.max}`), b.team);
  const plain = teamsHtml(board, DATA);
  for (const p of RULES.parties) assert.ok(plain.includes(`Max bid · best ${p}`));
  for (const t of board.teams) assert.ok(plain.includes(`${t.roster.length}/${RULES.max}`));
  const avail = availableHtml(board, DATA, { interactive: true, block: block.id });
  assert.equal((avail.match(/class="pick-c"/g) ?? []).length, board.available.length, "one button per unsold candidate");
  assert.ok(avail.includes(`<td class="num">${centsText(block.p, DATA.precision)}</td><td class="num strong">$${block.min_bid}</td>`));
  assert.equal(availableHtml(board, DATA).includes("pick-c"), false, "the static board has no buttons");
  assert.ok(candidateOptions(board, DATA, block.id).includes(`value="${block.id}" selected`));
  assert.match(candidateOptions(board, DATA), new RegExp(`· min \\$${block.min_bid}<`));
  assert.match(teamOptions(board, DATA, { candidate: block.id }), /· max \$\d+/);
  assert.match(teamOptions(board, DATA), /· cash \$\d+/);
  assert.equal(problemsHtml(board), "");
  const bad = boardFor(DATA, appendEntry(DATA.draft, { n: board.next.n, nominator: "m9", pass: true }));
  assert.match(problemsHtml(bad), /The draft record has problems/);
  assert.match(salesHtml(boardFor(DATA, { ...DATA.draft, nominations: [] }), DATA), /No nomination recorded yet/);
  const other = { ...DATA, precision: 0.0001 };
  assert.equal(centsText(0.12345, other.precision), "12.35¢", "places follow the price grid");
  assert.equal(centsText(null, DATA.precision), "—");
});

test("site/auction.js is browser code under the guardrails: no candidate ids, no percent literals, no network, no YAML, no number typed into the page", () => {
  const src = read(AUCTION_ENTRY);
  assert.deepEqual(findCandidateIds(src), []);
  assert.deepEqual(findPercentLiterals(stripComments(src)), []);
  assert.doesNotMatch(stripComments(src), /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|js-yaml/);
  assert.doesNotMatch(stripComments(src), /\$(?:\d)/, "no dollar figure typed in");
  assert.match(src, /JSON\.parse\(\$\("auction-data"\)\.textContent\)/, "everything comes from the embedded data");
});

test("the board's words follow config: the budget, the roster rule and the minimum-bid floor", () => {
  const other = structuredClone(CFG);
  other.scoring.draft.budget = 150;
  other.league.roster.max = 6;
  const html = buildPages({ cfg: other, now: "2026-12-04T12:00" })["draft.html"];
  assert.match(html, /Every team has \$150 to spend and buys up to 6 candidates/);
  assert.match(html, /its price × \$150, rounded up/);
});

test("the draft page states the rules the draft-pool lock SEALED (the ones its board uses), not a config edited since, and flags the drift", () => {
  const inputs = loadSiteInputs({ cfg, leagueDir: N.dir, statePath: join(N.root, "no-state.js"), wirePath: join(N.root, "no-wire.js") });
  const sealedLock = structuredClone(inputs.draftLock);
  sealedLock.meta.recipe = { ...sealedLock.meta.recipe, min_bid_fraction: 0.75, draft_budget: 100 };
  const edited = structuredClone(cfg);
  edited.scoring.draft.min_bid_fraction = 0.5;
  edited.scoring.draft.budget = 150;
  const args = { ...inputs, cfg: edited, draftLock: sealedLock, now: "2027-01-05T20:30", builtAt: "2027-01-05T20:30" };
  const html = buildPages(args)["draft.html"];
  const data = auctionData(siteModel(args));
  assert.equal(data.fraction, 0.75);
  assert.equal(data.budget, 100);
  assert.match(html, /minimum bid is 75% of its price × \$100, rounded up/);
  assert.doesNotMatch(html, /50% of its price/);
  assert.match(html, /Every team has \$100 to spend/);
  assert.doesNotMatch(html, /\$150 to spend/);
  assert.match(html, /class="warn">Config has changed since the draft-pool lock[^<]*draft\.min_bid_fraction is 0\.5 but the draft-pool lock[^<]*sealed 0\.75/);
  // With config matching the seal there is no drift note.
  const same = buildPages({ ...args, cfg })["draft.html"];
  assert.doesNotMatch(same, /Config has changed since the draft-pool lock/);
});
