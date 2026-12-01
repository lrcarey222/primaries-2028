/* Delegate dividends in the documents a delegate or the Chair follows:
   the generated rulebook's worked examples (GUARDRAIL 10: computed from config,
   checked here against an independent recomputation), including the
   early-state bonus, and the "Record a contest result" Issue Form, whose
   rendered block must be a valid results.yml record. */
import { test } from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import { loadConfigs, readText, paths } from "../../scripts/lib/io.js";
import { renderRulebook, dividendExample, earlyBonusExample, workedExample, holdWindows, EXAMPLE, FAVORS_DP } from "../../scripts/99_build_rulebook.mjs";
import { buildBallots, buildEvents, lastBallotByParty } from "../../lib/calendar.js";
import { contestLink } from "../../lib/dividends.js";
import { roundFavors } from "../../lib/economy.js";
import { validate } from "../../lib/schema.js";
import * as resultsSchema from "../../config/schema/results.schema.js";

const cfg = loadConfigs();

test("the rulebook's dividend example reconciles with the configured formula", () => {
  const dv = dividendExample(cfg);
  const { lot_contracts: lot } = cfg.scoring.auction;
  const payout = cfg.scoring.results.delegate_payout;
  const pledged = cfg.league.delegates[dv.party].pledged;
  const [first, revised] = dv.contest.revisions;
  const value = (won) => roundFavors((lot * payout * won) / pledged);
  const a = EXAMPLE.alpha.id;

  assert.equal(dv.rows.length, 2, "one dividend, one adjustment");
  assert.deepEqual(dv.rows.map((r) => r.kind), ["dividend", "dividend_adjustment"]);
  assert.equal(dv.rows[0].value, value(first.delegates[a]));
  assert.equal(dv.rows[1].value, roundFavors(value(revised.delegates[a]) - value(first.delegates[a])));
  assert.equal(dv.total, value(revised.delegates[a]), "the stake ends up paid the revised value");
  assert.ok(dv.rows.every((r) => r.candidate === a && r.manager === EXAMPLE.dividend.holder), "the unheld candidate pays nobody");
  assert.ok(first.credit > dv.contest.holding_ballot && revised.credit > first.credit, "forward only");
  assert.equal(dv.sweep, roundFavors(lot * payout));
});

test("the rulebook quotes the dividend rows, the pledged totals and the hold windows", () => {
  const md = renderRulebook(cfg);
  const dv = dividendExample(cfg);
  assert.match(md, /## Delegate dividends/);
  for (const r of dv.rows) assert.ok(md.includes(`\`${r.id}\``), `${r.id} missing`);
  assert.ok(md.includes(`**ƒ${dv.total.toFixed(FAVORS_DP)}**`), "the example's total");
  for (const party of cfg.league.parties)
    assert.ok(md.includes(`| ${party} | ${cfg.league.delegates[party].pledged.toLocaleString("en-US")} |`), `${party} pledged total`);
  const ballots = buildBallots(cfg.league.calendar);
  for (const h of holdWindows(ballots, lastBallotByParty(ballots, cfg.league.parties)))
    assert.ok(md.includes(`| ${h.label} (lock ${h.lock_date}) |`), `${h.label} hold window`);
  assert.match(md, /\*\*Final score\*\* = cash \+ settled stakes \+ all delegate dividends/);
  assert.match(md, /Contest results are not news/);
});

test("changing the payout or a pledged total changes the rulebook's dividend figures", () => {
  const bumped = structuredClone(cfg);
  bumped.scoring.results.delegate_payout = 0.25;
  assert.notEqual(renderRulebook(bumped), renderRulebook(cfg));
  assert.equal(dividendExample(bumped).sweep, roundFavors(cfg.scoring.auction.lot_contracts * 0.25));
  const resized = structuredClone(cfg);
  resized.league.delegates.D.pledged = 1000;
  assert.notEqual(dividendExample(resized).rows[0].value, dividendExample(cfg).rows[0].value);
});

test("the contest Issue Form renders a block that is a valid results.yml contest", () => {
  const form = yaml.load(readText(paths.from(".github", "ISSUE_TEMPLATE", "contest.yml")));
  assert.deepEqual(form.labels, ["result"]);
  const ids = form.body.map((b) => b.id).filter(Boolean);
  for (const id of ["kind", "party", "contest_id", "event", "label", "date", "contest_delegates", "delegates", "source", "record"]) assert.ok(ids.includes(id), `field ${id}`);
  const block = form.body.find((b) => b.id === "record").attributes.value;
  // Pasted unedited, the placeholder source is rejected: the Chair must cite one.
  const unedited = validate(resultsSchema.schema, { meta: { version: "1.0.0" }, nominees: [], contests: yaml.load(block.split(/^# Revision.*$/m)[0]) });
  assert.deepEqual(unedited.errors.map((e) => e.path), ["contests[0].source"]);
  const cited = block.replaceAll("\"…\"", "\"State party release (fictional)\"");
  const [firstRecord, revisionPart] = cited.split(/^# Revision.*$/m);
  const contests = yaml.load(firstRecord);
  const doc = { meta: { version: "1.0.0" }, nominees: [], contests };
  const r = validate(resultsSchema.schema, doc);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  // The revision snippet is an item for that contest's revisions: list.
  const revision = yaml.load(revisionPart.replace(/^ {4}/gm, ""));
  const revised = structuredClone(doc);
  revised.contests[0].revisions.push(...revision);
  assert.equal(validate(resultsSchema.schema, revised).ok, true);
  const ctx = { parties: cfg.league.parties, delegates: cfg.league.delegates, firstLockDate: buildBallots(cfg.league.calendar)[0].lock_date };
  assert.deepEqual(resultsSchema.crossChecks(revised, ctx).errors, []);
  for (const id of Object.keys(revision[0].delegates)) assert.match(id, /^[DR]-ZZ/, "fictional ids only");
});

test("the rulebook's early-state bonus example reconciles with the configured formula", () => {
  const eb = earlyBonusExample(cfg);
  const { lot_contracts: lot } = cfg.scoring.auction;
  const { delegate_payout: payout, early_state_bonus: bonus } = cfg.scoring.results;
  const pledged = cfg.league.delegates[eb.party].pledged;
  const a = EXAMPLE.alpha.id;
  const won = EXAMPLE.early.delegates[a];
  const total = EXAMPLE.early.contest_delegates;
  assert.equal(won * 2, total, "the example's stake wins half of an early contest (12 of 24)");
  assert.equal(eb.contest.early, true, "the example contest is early");
  assert.equal(eb.rows.length, 1, "one dividend row carries both parts");
  const [row] = eb.rows;
  assert.equal(row.kind, "dividend");
  assert.equal(row.candidate, a);
  assert.equal(row.manager, EXAMPLE.early.holder);
  const delegatePart = roundFavors((lot * payout * won) / pledged);
  const earlyPart = roundFavors((lot * bonus * won) / total);
  assert.equal(row.inputs.delegate_component, delegatePart);
  assert.equal(row.inputs.early_component, earlyPart);
  assert.equal(row.inputs.contest_delegates, total);
  assert.equal(row.inputs.early_state_bonus, bonus);
  assert.equal(row.inputs.event, EXAMPLE.early.event);
  assert.equal(row.value, roundFavors(delegatePart + earlyPart), "the row is the sum of its parts");
  assert.equal(eb.total, row.value);
  assert.ok(earlyPart > delegatePart, "the bonus is what makes a small early state matter");
  assert.equal(eb.early_sweep, roundFavors(lot * bonus));
  assert.equal(eb.sweep, roundFavors(lot * payout));
  assert.ok(eb.contest.revisions[0].credit > eb.contest.holding_ballot, "forward only");
});

test("the rulebook explains the early-state bonus: formula, cap, early contests and the worked row", () => {
  const md = renderRulebook(cfg);
  const eb = earlyBonusExample(cfg);
  const dp = workedExample(cfg.scoring).dp;
  const f = (n) => `ƒ${n.toFixed(dp)}`;
  const fd = (n) => `ƒ${n.toFixed(FAVORS_DP)}`;
  const { lot_contracts: lot } = cfg.scoring.auction;
  const bonus = cfg.scoring.results.early_state_bonus;
  assert.match(md, /\*\*The early-state bonus\.\*\*/);
  assert.match(md, /### Worked example: the early-state bonus/);
  assert.ok(md.includes(`early-state bonus = ${lot} × ${bonus} × delegates the candidate won there ÷ the delegates that contest awards`), "the formula, from config");
  assert.ok(md.includes(`**So delegate dividends pay at most ${f(eb.sweep)} per stake across the season, plus ${f(eb.early_sweep)} for each early contest swept.**`), "the cap statement");
  assert.match(md, /does not grow with a state's size, by design/);
  const events = buildEvents(cfg.league.calendar);
  const early = events.filter((e) => e.kind === "contest" && e.early);
  assert.ok(early.length > 0, "config marks some contests early");
  for (const e of early) {
    assert.ok(md.includes(`| ${e.date ?? "TBD"} | ${e.label} | ${e.party} |`), `${e.id} in the early-contest table`);
    assert.ok(md.includes(`${e.label} (**early**)`), `${e.id} marked early in the calendar`);
  }
  for (const e of events.filter((x) => !x.early)) assert.ok(!md.includes(`${e.label} (**early**)`), `${e.id} is not early`);
  const [row] = eb.rows;
  assert.ok(md.includes(`| \`${row.id}\` | ${fd(row.inputs.delegate_component)} | ${fd(row.inputs.early_component)} | +${fd(row.value)} |`), "the worked row with both parts");
  assert.ok(md.includes(`${lot} × ${bonus} × ${EXAMPLE.early.delegates[EXAMPLE.alpha.id]} ÷ ${EXAMPLE.early.contest_delegates} = **${fd(row.inputs.early_component)}**`));
});

test("changing early_state_bonus changes the rulebook's bonus figures; at 0 only the delegate part is paid", () => {
  const bumped = structuredClone(cfg);
  bumped.scoring.results.early_state_bonus = 0.1;
  assert.notEqual(renderRulebook(bumped), renderRulebook(cfg));
  assert.equal(earlyBonusExample(bumped).early_sweep, roundFavors(cfg.scoring.auction.lot_contracts * 0.1));
  assert.ok(earlyBonusExample(bumped).total > earlyBonusExample(cfg).total);
  const none = structuredClone(cfg);
  none.scoring.results.early_state_bonus = 0;
  const [row] = earlyBonusExample(none).rows;
  assert.equal(row.inputs.early_component, 0);
  assert.equal(row.value, row.inputs.delegate_component);
});

test("the contest Issue Form's event link must be edited: unedited it names no calendar event; linked to an early one it pays the bonus", () => {
  const form = yaml.load(readText(paths.from(".github", "ISSUE_TEMPLATE", "contest.yml")));
  const block = form.body.find((b) => b.id === "record").attributes.value.replaceAll("\"…\"", "\"State party release (fictional)\"");
  const [firstRecord, revisionPart] = block.split(/^# Revision.*$/m);
  const contests = yaml.load(firstRecord);
  contests[0].revisions.push(...yaml.load(revisionPart.replace(/^ {4}/gm, "")));
  const doc = { meta: { version: "1.0.0" }, nominees: [], contests };
  assert.equal(validate(resultsSchema.schema, doc).ok, true);
  assert.ok(contests[0].revisions.every((r) => Number.isInteger(r.contest_delegates)), "every revision records contest_delegates");
  const base = { parties: cfg.league.parties, delegates: cfg.league.delegates, firstLockDate: buildBallots(cfg.league.calendar)[0].lock_date };
  // Against the real calendar the placeholder event is unknown: the Chair must name the real one or delete the line.
  const real = resultsSchema.crossChecks(doc, { ...base, events: buildEvents(cfg.league.calendar) });
  assert.ok(real.errors.some((m) => m.includes(`event ${contests[0].event} is not in config/league.yml calendar.events`)), JSON.stringify(real.errors));
  // Linked to an early event of its party on its date, it is valid and early.
  const day = typeof contests[0].date === "string" ? contests[0].date : contests[0].date.toISOString().slice(0, 10);
  const events = [{ id: contests[0].event, label: contests[0].label, kind: "contest", party: contests[0].party, date: day, status: "confirmed", early: true }];
  assert.deepEqual(resultsSchema.crossChecks(doc, { ...base, events }).errors, []);
  assert.equal(contestLink({ contest: contests[0], events }).early, true);
  // Without contest_delegates on its latest revision an early contest is refused; on an
  // earlier, superseded revision it is a warning (that revision pays no bonus).
  const bare = structuredClone(doc);
  delete bare.contests[0].revisions.at(-1).contest_delegates;
  assert.ok(resultsSchema.crossChecks(bare, { ...base, events }).errors.some((m) => m.includes("contest_delegates is required")));
  const bareFirst = structuredClone(doc);
  delete bareFirst.contests[0].revisions[0].contest_delegates;
  const bf = resultsSchema.crossChecks(bareFirst, { ...base, events });
  assert.deepEqual(bf.errors, []);
  assert.ok(bf.warnings.some((m) => m.includes("contest_delegates is required") && m.includes("pays no early-state bonus")));
  for (const r of contests[0].revisions) for (const id of Object.keys(r.delegates)) assert.match(id, /^[DR]-ZZ/, "fictional ids only");
});
