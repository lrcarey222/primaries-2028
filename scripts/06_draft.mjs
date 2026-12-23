#!/usr/bin/env node
/* ============================================================================
   06 — the auction draft (docs/design.md section 5).
   ----------------------------------------------------------------------------
   usage: node scripts/06_draft.mjs                 the order, the sales so far, cash left
          node scripts/06_draft.mjs --next          who nominates next, each team's
                                                    maximum bid, the best available
          node scripts/06_draft.mjs --check         validate league/draft.yml (exit 1 on error)
          node scripts/06_draft.mjs --import <file> validate a draft file exported by the
                                                    auction board and write it, in canonical
                                                    form, to league/draft.yml
          node scripts/06_draft.mjs --board         write site/draft.html with lib/site.js
          node scripts/06_draft.mjs --json          the auction board model as JSON

   The draft is a live nomination auction run by the Chair on a call. The
   Chair records each nomination on the auction board (site/draft.html), which
   validates every sale with lib/auction_draft.js and exports league/draft.yml;
   this script re-checks that file with the same rules (replayDraft) against
   the register (league/roster.yml) and the sealed draft-pool lock
   (league/prices/draft.yml: the pool and each candidate's minimum bid).
   Lock 0 freezes it (meta.draft_sha256) and refuses an incomplete draft.

   The nomination order is the Chair's explicit `order`, or the sorted team ids
   shuffled with order_seed (default: the sha256 of the draft-pool lock).
   ============================================================================ */
import yaml from "js-yaml";
import { loadConfigs, paths, writeTextAtomic, relative, log, readTextIfExists } from "./lib/io.js";
import { validate } from "../lib/schema.js";
import { draftBoard, auctionPool, bidRules, draftRulesOf, emptyDraft, renderDraftLog } from "../lib/auction_draft.js";
import { rosterRules } from "../lib/rosters.js";
import { decimalsOf } from "../lib/market.js";
import * as draftSchema from "../config/schema/draft.schema.js";
import { loadSeason, draftPath, LEAGUE_DIR } from "./lib/league.js";

const MODES = ["next", "check", "board", "json", "import"];

export function parseArgs(argv) {
  const out = { mode: "order", file: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, "");
    if (!MODES.includes(k)) throw new Error(`unknown argument ${argv[i]}`);
    out.mode = k;
    if (k === "import") {
      out.file = argv[++i] ?? null;
      if (!out.file) throw new Error("--import needs the path of the file the auction board exported");
    }
  }
  return out;
}

/** Shape errors in a parsed draft document. */
function shapeErrors(draft, label) {
  const v = validate(draftSchema.schema, draft, { label });
  if (!v.ok) return v.errors.map((e) => `${label}: ${e.path || "(root)"} ${e.message}`);
  return draftSchema.crossChecks(draft).errors.map((m) => `${label}: ${m}`);
}

/**
 * Everything the draft commands need.
 * @param {object} args { cfg, dir, draft (a parsed document to check instead of league/draft.yml) }
 * @returns {{errors, warnings, board, draft, frozen}}  frozen: lock 0 is sealed (the draft can no longer change)
 */
export function draftState({ cfg = loadConfigs(), dir = LEAGUE_DIR, draft: given = null } = {}) {
  const errors = [];
  const loaded = loadSeason(cfg, { dir });
  const text = given ? undefined : readTextIfExists(draftPath({ dir }));
  const draft = given ?? (text === undefined ? emptyDraft() : yaml.load(text));
  if (given || text !== undefined) errors.push(...shapeErrors(draft, "league/draft.yml"));
  if (!loaded.draftLock) errors.push("the draft-pool lock (league/prices/draft.yml) is not sealed yet: run `npm run price-lock -- --draft` at calendar.draft.pool_lock");
  const teams = loaded.teams.map((t) => t.id);
  if (!teams.length) errors.push("the team register (league/roster.yml) lists no teams");
  const frozen = Boolean(loaded.locks[0]);
  if (errors.length) return { errors, warnings: [], board: null, draft, frozen };
  // The rules the draft-pool lock sealed, not later config edits (drift is an error by name).
  const sealed = draftRulesOf(loaded.draftLock.doc, { bid: bidRules(cfg.scoring), rules: rosterRules(cfg.league) });
  const board = draftBoard({
    draft, pool: auctionPool(loaded.draftLock.doc, sealed.bid), teams, rules: sealed.rules, budget: sealed.budget,
    defaultSeed: loaded.draftLock.sha256, limits: cfg.league.teams, requireComplete: frozen,
    names: Object.fromEntries(loaded.teams.map((t) => [t.id, t.name])), note: cfg.scoring.draft.note ?? null,
  });
  board.errors.push(...sealed.drift);
  return { errors: board.errors, warnings: board.warnings, board, draft, frozen };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfigs();
  if (args.mode === "import") return importDraft(cfg, args.file);
  const st = draftState({ cfg });
  const price = (p) => (p === null || p === undefined ? "NA" : p.toFixed(decimalsOf(cfg.scoring.market.price_precision)));
  for (const w of st.warnings) log.warn(w);
  if (args.mode === "json") {
    console.log(JSON.stringify(st.board, null, 2));
    process.exitCode = st.errors.length ? 1 : 0;
    return;
  }
  if (!st.board) {
    st.errors.forEach((e) => log.error(e));
    process.exitCode = 1;
    return;
  }
  const b = st.board;
  if (args.mode === "check") {
    st.errors.forEach((e) => log.error(e));
    if (!st.errors.length) log.ok(`league/draft.yml is valid: ${b.sales.length} sale(s)${b.complete ? ", the draft has ended" : ""}`);
    process.exitCode = st.errors.length ? 1 : 0;
    return;
  }
  if (args.mode === "board") {
    importSite().then((mod) => {
      if (typeof mod?.renderDraftBoard !== "function") {
        log.error("lib/site.js has no renderDraftBoard yet: the auction board page belongs to the site (use --next or --json meanwhile)");
        process.exitCode = 1;
        return;
      }
      const out = paths.site("draft.html");
      writeTextAtomic(out, mod.renderDraftBoard({ board: b, league: cfg.league, scoring: cfg.scoring }));
      log.ok(`wrote ${relative(out)}`);
    });
    return;
  }
  log.heading("Nomination order (snakes: first to last, then last to first)");
  log.info(`  ${b.order.join(", ")}`);
  if (b.note) log.info(`  ${b.note}`);
  if (args.mode === "next") {
    if (!b.next) { log.ok("the draft has ended: a full rotation passed with no sale"); return; }
    log.heading(`Nomination ${b.next.n} — ${b.next.nominator}${b.next.must_nominate ? " (must nominate: lacks a party)" : ""}`);
    if (b.next.skipped.length) log.info(`  skipped: ${b.next.skipped.join(", ")}`);
    log.info(`  absent-manager nomination: ${b.next.auto ? `${b.next.auto.candidate} at $${b.next.auto.opening}` : "pass"}`);
    log.heading("Maximum bids (best available of each party)");
    for (const t of b.teams) {
      const parts = cfg.league.parties.map((p) => {
        const m = t.max_bid[p];
        return m ? `${p}: ${m.candidate} max $${m.max}${m.reason ? ` (${m.reason})` : ""}` : `${p}: none left`;
      });
      log.info(`  ${t.team.padEnd(8)} cash $${String(t.cash).padStart(3)}  ${t.roster.length}/${cfg.league.roster.max}  ${parts.join("  ")}`);
    }
    log.heading("Best available");
    for (const c of b.available.slice(0, cfg.league.roster.max * 2))
      log.info(`  ${c.id.padEnd(16)} ${c.party}  ${price(c.p)}  min $${c.min_bid}`);
    return;
  }
  log.heading("Sales");
  for (const s of b.sales) log.info(`  ${String(s.n).padStart(3)}. ${s.candidate.padEnd(16)} to ${s.team.padEnd(8)} $${s.price} (minimum $${s.min_bid}; nominated by ${s.nominator})`);
  log.heading("Teams");
  for (const t of b.teams) log.info(`  ${t.team.padEnd(8)} spent $${t.spent}, FAAB $${t.cash}, ${t.roster.length} candidate(s)${t.lacks.length ? `, lacks ${t.lacks.join(" and ")}` : ""}`);
  st.errors.forEach((e) => log.error(e));
  process.exitCode = st.errors.length ? 1 : 0;
}

/** --import: check the board's export and write it canonically to league/draft.yml. */
function importDraft(cfg, file) {
  const text = readTextIfExists(file);
  if (text === undefined) { log.error(`${file}: no such file`); process.exitCode = 1; return; }
  let draft;
  try { draft = yaml.load(text); } catch (e) { log.error(`${file}: not YAML — ${e.message}`); process.exitCode = 1; return; }
  const st = draftState({ cfg, draft });
  if (st.frozen) st.errors.push("lock 0 is sealed: the draft is frozen (meta.draft_sha256) and league/draft.yml can no longer change");
  st.warnings.forEach((w) => log.warn(w));
  if (st.errors.length) {
    st.errors.forEach((e) => log.error(e));
    log.error("league/draft.yml was not written");
    process.exitCode = 1;
    return;
  }
  const out = draftPath();
  writeTextAtomic(out, renderDraftLog(draft));
  log.ok(`wrote ${relative(out)}: ${st.board.sales.length} sale(s)${st.board.ended ? ", the draft has ended" : `; nomination ${st.board.next.n} is ${st.board.next.nominator}'s`}`);
}

function importSite() {
  return import("../lib/site.js").catch(() => null);
}

if (process.argv[1]?.endsWith("06_draft.mjs")) {
  main();
}
