/* ============================================================================
   SETTLEMENT — a recorded nominee settles that party at the next lock.
   ----------------------------------------------------------------------------
   docs/design.md section 12. When the Chair records a party's nominee in
   league/results.yml `nominees:`, the party SETTLES at the first weekly lock
   whose moment is at or after the record's recorded_at AND whose sealed
   snapshot saw the record (the lock's meta.nominees, written by
   scripts/10_price_lock.mjs exactly like meta.contest_revisions). At that lock
   the party's prices are SETTLEMENT PRICES instead of market prices:

     the nominee           endgame.settlement_prices.nominee   (1.0)
     every other candidate endgame.settlement_prices.others    (0.0)

   so the final move scores like any other week. After its settlement lock a
   party's candidates are frozen: no more move rows, not eligible, not
   claimable. The season's final lock is the one at which the second party
   settles.

   A nominee record a lock saw is APPEND-ONLY, like a contest revision: editing
   or deleting it afterwards is a scoring error (nomineeSnapshotIssues).

   A party with no recorded nominee settles nobody: an unrecorded result is
   unknown, not a loss (GUARDRAIL 2).

   Pure. No IO, no clock, no config imports.
   ============================================================================ */
import { parseCivil, compareCivil, formatCivil } from "./calendar.js";

const moment = (v) => formatCivil(parseCivil(v));

/**
 * Resolve each candidate's outcome from the recorded nominees.
 *
 * @param {object} args
 *   calls  [{ party: "D", winner: "D-ZZALPHA", source: "..." }] — league/results.yml nominees
 *   pool   [{ id: "D-ZZALPHA", party: "D" }, ...] — every candidate that may be on a roster
 * @returns {{ results: Record<string, {won: boolean, party: string, source: string|null}>, unmatched: string[] }}
 */
export function resolveNominees({ calls = [], pool = [] }) {
  const results = {};
  const unmatched = [];
  const byId = new Map(pool.map((c) => [c.id, c]));
  const seenParty = new Set();

  for (const call of calls) {
    if (!call?.winner) { unmatched.push(`a result for party ${call?.party ?? "?"} names no winner`); continue; }
    const winner = byId.get(call.winner);
    if (!winner) { unmatched.push(`${call.winner} is not a candidate in any price lock`); continue; }
    if (call.party && call.party !== winner.party) {
      unmatched.push(`${call.winner} is recorded as the ${call.party} nominee but is in party ${winner.party}`);
      continue;
    }
    if (seenParty.has(winner.party)) {
      unmatched.push(`party ${winner.party} has more than one recorded nominee; the second (${call.winner}) is ignored`);
      continue;
    }
    seenParty.add(winner.party);
    const source = call.source ?? null;
    results[winner.id] = { won: true, party: winner.party, source };
    for (const c of pool) {
      if (c.id === winner.id || c.party !== winner.party) continue;
      results[c.id] = { won: false, party: c.party, source };
    }
  }
  return { results, unmatched };
}

/** What a price lock seals about league/results.yml nominees: [{party, winner, recorded_at}]. */
export function nomineeSnapshot(nominees = []) {
  return (nominees ?? []).map((n) => ({ party: n.party, winner: n.winner, recorded_at: moment(n.recorded_at) }));
}

/**
 * APPEND-ONLY. A nominee record a sealed lock saw (its meta.nominees) must
 * still read as it did then. One error per record edited or deleted since,
 * naming the first lock that saw it.
 * @param {object} args { nominees: league/results.yml nominees, snapshots: {[k]: meta.nominees | null} }
 * @returns {string[]}
 */
export function nomineeSnapshotIssues({ nominees = [], snapshots = {} }) {
  const out = [];
  const now = new Map((nominees ?? []).map((n) => [n.party, n]));
  const reported = new Set();
  for (const k of Object.keys(snapshots ?? {}).map(Number).sort((a, b) => a - b)) {
    for (const e of Array.isArray(snapshots[k]) ? snapshots[k] : []) {
      if (reported.has(e.party)) continue;
      const n = now.get(e.party);
      if (!n) {
        reported.add(e.party);
        out.push(`the ${e.party} nominee record (${e.winner}, recorded_at ${e.recorded_at}) was in league/results.yml when lock ${k} was sealed, ` +
          "but it is gone now. A nominee a lock has seen is append-only: restore it, and correct a wrong nominee with a price ruling on that lock.");
      } else if (n.winner !== e.winner || moment(n.recorded_at) !== moment(e.recorded_at)) {
        reported.add(e.party);
        out.push(`the ${e.party} nominee record has been edited since lock ${k} sealed it (then ${e.winner} at ${e.recorded_at}; ` +
          `now ${n.winner} at ${moment(n.recorded_at)}). Restore it, and correct a wrong nominee with a price ruling on that lock.`);
      }
    }
  }
  return out;
}

/**
 * Which parties settle at lock `lock` (the price lock script calls this with
 * the nominees in league/results.yml at the lock moment). A party settles at
 * the first lock whose moment is at or after the record's recorded_at, unless
 * it already settled at an earlier lock (`settledBefore`).
 * @param {object} args { nominees, lock: buildWeeks() entry, settledBefore: {party: k} }
 * @returns {{[party]: {nominee, recorded_at, source}}}
 */
export function settlingAt({ nominees = [], lock, settledBefore = {} }) {
  const out = {};
  for (const n of nominees ?? []) {
    if (settledBefore[n.party] !== undefined && settledBefore[n.party] !== null) continue;
    if (compareCivil(parseCivil(n.recorded_at), parseCivil(lock.price_lock)) > 0) continue;
    out[n.party] = { nominee: n.winner, recorded_at: moment(n.recorded_at), source: n.source ?? null };
  }
  return out;
}

/**
 * The settlement price for a candidate of a settling party.
 * @param {string} candidate
 * @param {string} nominee
 * @param {object} prices endgame.settlement_prices {nominee, others}
 */
export function settlementPrice(candidate, nominee, prices) {
  return candidate === nominee ? prices.nominee : prices.others;
}

/**
 * Each party's settlement lock, read from the sealed price locks: the lock
 * whose meta.parties marks the party settled there (settled_at === k).
 * @param {object} locks {[k]: normalised lock with .parties}
 * @returns {{[party]: {k, nominee}}}
 */
export function settlementLocks(locks = {}) {
  const out = {};
  for (const k of Object.keys(locks).map(Number).sort((a, b) => a - b)) {
    for (const [party, s] of Object.entries(locks[k]?.parties ?? {})) {
      if (out[party] || s?.status !== "settled") continue;
      out[party] = { k: s.settled_at ?? k, nominee: s.nominee ?? null };
    }
  }
  return out;
}

/** Rows that need a ruling before the season can be scored. */
export function adjudicationQueue(rows) {
  return rows.filter((r) => r.needs_adjudication && !r.voided).map((r) => ({
    row: r.id, team: r.team ?? null, candidate: r.candidate, kind: r.kind, reason: r.inputs?.gap ?? null,
  }));
}
