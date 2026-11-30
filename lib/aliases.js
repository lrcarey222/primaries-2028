/* ============================================================================
   ALIASES — candidate identity and cross-venue mapping (docs/design.md section 3).
   ----------------------------------------------------------------------------
   Pure. A candidate id is `<party>-<SURNAME-SLUG>`, derived from the scoring
   venue's display name (the Polymarket market's groupItemTitle). Everything that
   ties one candidate to the other venues (the PredictIt contract, the FEC
   candidate id, a news-query override) lives in league/aliases.yml, which the
   Chair confirms by hand.

   AN AUTOMATIC MATCH IS A PROPOSAL, NEVER A FACT
   ----------------------------------------------
   Two venues spelling a name the same way is evidence, not proof. So every match
   this module makes comes back with `confirmed: false`; only the Chair flips it.
   An unconfirmed mapping may be displayed, but the lock file says when a
   cross-check rests on one.

   No candidate name appears in this file (GUARDRAIL 1). Examples use the
   reserved fixture prefix ZZ.

   league/aliases.yml shape (validated by aliasesSchema below):

     version: 1
     candidates:
       D-ZZALPHA:
         party: D
         label: Zara Alpha                 display name, from the scoring venue
         confirmed: false                  the Chair has checked this identity
         match_basis: new_listing          how the entry was proposed
         proposed_at: 2026-12-12T00:00     civil ET
         proposed_by: scripts/10_price_lock.mjs
         confirmed_by: null
         confirmed_at: null
         polymarket: { market_id: "900101", title: Zara Alpha }
         predictit: { contract_id: 70101, name: Zara Alpha, confirmed: false, match_basis: normalised_name }
         fec: { candidate_id: null, confirmed: false }
         news_query: null                  GDELT query override; null = derived from the label
         note: null
   ============================================================================ */
import { S } from "./schema.js";

export const PARTIES_PATTERN = /^[DR]$/;
export const CANDIDATE_ID_PATTERN = /^[DR]-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/;
export const MATCH_BASES = Object.freeze(["new_listing", "market_id", "normalised_name", "surname", "manual"]);

const civil = S.date({ withTime: true });
const optionalCivil = S.nullable(civil);
const nullableString = S.nullable(S.string({ minLength: 1 }));

const polymarketRef = S.object(
  { market_id: S.string({ minLength: 1 }), title: S.string({ minLength: 1 }) },
);
const predictitRef = S.object(
  {
    contract_id: S.number({ integer: true, min: 1 }),
    name: S.string({ minLength: 1 }),
    confirmed: S.boolean(),
    match_basis: S.enum([...MATCH_BASES]),
  },
  { optional: ["match_basis"] },
);
const fecRef = S.object(
  { candidate_id: S.nullable(S.string({ pattern: /^[HSP][0-9A-Z]+$/ })), confirmed: S.boolean() },
);

export const aliasEntry = S.object(
  {
    party: S.string({ pattern: PARTIES_PATTERN }),
    label: S.string({ minLength: 1 }),
    confirmed: S.boolean(),
    match_basis: S.enum([...MATCH_BASES]),
    proposed_at: optionalCivil,
    proposed_by: nullableString,
    confirmed_by: nullableString,
    confirmed_at: optionalCivil,
    polymarket: S.nullable(polymarketRef),
    predictit: S.nullable(predictitRef),
    fec: S.nullable(fecRef),
    news_query: nullableString,
    note: nullableString,
  },
  {
    optional: [
      "match_basis", "proposed_at", "proposed_by", "confirmed_by", "confirmed_at",
      "polymarket", "predictit", "fec", "news_query", "note",
    ],
  },
);

export const aliasesSchema = S.object({
  version: S.number({ integer: true, min: 1 }),
  candidates: S.nullable(S.record(aliasEntry, { keyPattern: CANDIDATE_ID_PATTERN })),
});

/** Cross-field checks the schema cannot express. Returns { errors, warnings }. */
export function checkAliases(doc) {
  const errors = [];
  const warnings = [];
  const entries = Object.entries(doc?.candidates ?? {});
  const seenMarket = new Map();
  const seenContract = new Map();
  for (const [id, e] of entries) {
    if (id.slice(0, 1) !== e.party) // literal-ok: the party letter is the first character of an id
      errors.push(`${id}: party ${e.party} does not match the id's party prefix`);
    if (e.confirmed && (!e.confirmed_by || !e.confirmed_at))
      warnings.push(`${id}: confirmed but confirmed_by / confirmed_at are not recorded`);
    const mid = e.polymarket?.market_id;
    if (mid) {
      if (seenMarket.has(mid)) errors.push(`${id}: polymarket market ${mid} is already mapped to ${seenMarket.get(mid)}`);
      seenMarket.set(mid, id);
    }
    const cid = e.predictit?.contract_id;
    if (cid !== undefined && cid !== null) {
      if (seenContract.has(cid)) errors.push(`${id}: predictit contract ${cid} is already mapped to ${seenContract.get(cid)}`);
      seenContract.set(cid, id);
    }
  }
  return { errors, warnings };
}

/* --------------------------------------------------------------------------
   Names
   -------------------------------------------------------------------------- */

/* Generational suffixes are not surnames. Without this, two different "Jr."s in
   one party would both slug to JR. They are kept as a discriminator instead. */
const SUFFIXES = new Set(["JR", "SR", "II", "III", "IV", "V"]);

function stripDiacritics(s) {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** Remove parentheticals and quoted nicknames: `A 'Nick' B (note)` -> `A B`. */
function bareName(name) {
  return stripDiacritics(String(name ?? ""))
    .replace(/\(.*?\)/g, " ")
    .replace(/["“”][^"“”]*["“”]/g, " ")
    .replace(/(^|\s)['‘’][^'‘’]*['‘’](?=\s|$)/g, " ")
    .trim();
}

/** Name tokens, upper-cased, letters only (hyphens inside a token kept). */
function tokens(name) {
  return bareName(name)
    .split(/[\s,]+/)
    .map((t) => t.toUpperCase().replace(/[^A-Z-]/g, "").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-"))
    .filter(Boolean);
}

/**
 * Surname slug (ported from the midterms `nomineeSlug`, with two changes: a
 * generational suffix is appended rather than used as the surname, and a
 * hyphenated surname keeps its hyphen).
 *   "Zara Alpha" -> "ALPHA"; "Zed Q. Omega Jr." -> "OMEGA-JR"; "" -> "UNKNOWN"
 */
export function surnameSlug(name) {
  const t = tokens(name);
  const suffixes = [];
  while (t.length > 1 && SUFFIXES.has(t[t.length - 1].replace(/-/g, ""))) suffixes.unshift(t.pop());
  const last = t.pop();
  if (!last) return "UNKNOWN";
  return [last, ...suffixes].join("-");
}

/** First-name slug, for disambiguating a surname collision. */
export function firstNameSlug(name) {
  const t = tokens(name);
  return t.length > 1 ? t[0].replace(/-/g, "") : "";
}

/**
 * Normalised name for cross-venue matching: no diacritics, punctuation, quoted
 * nicknames or parentheticals; lower case; single spaces. `Z.Q. Alpha` and
 * `ZQ Alpha` normalise alike.
 */
export function normaliseName(name) {
  return bareName(name)
    .toLowerCase()
    .replace(/[.'‘’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/* --------------------------------------------------------------------------
   Ids
   -------------------------------------------------------------------------- */

/**
 * Assign ids to NEW candidates without disturbing existing ones.
 *
 * Ids already in use (aliases.yml, prior lock files) are never reassigned: a
 * candidate who was D-ZZALPHA at ballot 2 is D-ZZALPHA at ballot 9 even if a
 * second Alpha appears. For the newcomers:
 *   1. <party>-<SURNAME> if free and no other newcomer in this batch wants it;
 *   2. else <party>-<SURNAME>-<FIRSTNAME>;
 *   3. else that plus -2, -3, ... in the order given (callers sort the batch).
 *
 * @param {{key: string, party: string, name: string}[]} newcomers
 * @param {Iterable<string>} taken  ids already in use
 * @returns {Map<string, string>}   key -> id
 */
export function assignIds(newcomers, taken = []) {
  const used = new Set(taken);
  const out = new Map();
  const base = (n) => `${n.party}-${surnameSlug(n.name)}`;
  const counts = new Map();
  for (const n of newcomers) counts.set(base(n), (counts.get(base(n)) ?? 0) + 1);

  for (const n of newcomers) {
    const b = base(n);
    let id = b;
    if (used.has(id) || counts.get(b) > 1) {
      const first = firstNameSlug(n.name);
      id = first ? `${b}-${first}` : b;
      let k = 2; // literal-ok: the first numbered duplicate is -2
      const stem = id;
      while (used.has(id)) id = `${stem}-${k++}`;
    }
    used.add(id);
    out.set(n.key, id);
  }
  return out;
}

/* --------------------------------------------------------------------------
   Resolving venue listings against aliases.yml
   -------------------------------------------------------------------------- */

/**
 * Map scoring-venue markets to candidate ids.
 *
 * Lookup order for each market: an alias with the same Polymarket market_id; then
 * an id seen against that market_id in a prior lock; then an alias with the same
 * party and normalised label. Anything left is a newcomer and gets a fresh id via
 * assignIds() plus an alias PROPOSAL (confirmed: false).
 *
 * @param {{market_id: string, party: string, title: string}[]} markets
 * @param {object} aliases    parsed league/aliases.yml (or {})
 * @param {{id: string, market_id: string}[]} priorIds   from earlier lock files
 * @returns {{ids: Map<market_id, id>, proposals: object[], basis: Map<market_id, string>}}
 */
export function resolveMarkets(markets, aliases = {}, priorIds = []) {
  const entries = Object.entries(aliases?.candidates ?? {});
  const byMarket = new Map(entries.filter(([, e]) => e.polymarket?.market_id).map(([id, e]) => [e.polymarket.market_id, id]));
  const byPrior = new Map(priorIds.map((p) => [p.market_id, p.id]));
  const byName = new Map(entries.map(([id, e]) => [`${e.party}|${normaliseName(e.label)}`, id]));
  const ids = new Map();
  const basis = new Map();
  const newcomers = [];
  const claimed = new Set();

  for (const m of markets) {
    let id = byMarket.get(m.market_id);
    let how = "market_id";
    if (!id && byPrior.has(m.market_id)) { id = byPrior.get(m.market_id); how = "market_id"; }
    if (!id) {
      const named = byName.get(`${m.party}|${normaliseName(m.title)}`);
      if (named && !claimed.has(named)) { id = named; how = "normalised_name"; }
    }
    if (id) {
      ids.set(m.market_id, id);
      basis.set(m.market_id, how);
      claimed.add(id);
    } else {
      newcomers.push({ key: m.market_id, party: m.party, name: m.title });
    }
  }

  newcomers.sort((a, b) => (a.party + a.name < b.party + b.name ? -1 : a.party + a.name > b.party + b.name ? 1 : 0));
  const taken = [...entries.map(([id]) => id), ...priorIds.map((p) => p.id), ...ids.values()];
  const fresh = assignIds(newcomers, taken);
  const proposals = [];
  for (const n of newcomers) {
    const id = fresh.get(n.key);
    ids.set(n.key, id);
    basis.set(n.key, "new_listing");
    proposals.push({
      id,
      entry: {
        party: n.party,
        label: n.name,
        confirmed: false,
        match_basis: "new_listing",
        polymarket: { market_id: n.key, title: n.name },
        predictit: null,
        fec: null,
        news_query: null,
      },
    });
  }
  return { ids, proposals, basis };
}

/**
 * Map PredictIt contracts to candidate ids.
 *
 * A contract already mapped in aliases.yml uses that mapping (confirmed or not,
 * and the result says which). Otherwise it is matched to a candidate of the same
 * party by normalised name, then by a surname that is unique on both sides; such
 * a match is returned as a PROPOSAL with confirmed: false.
 *
 * @param {{contract_id: number, party: string, name: string}[]} contracts
 * @param {{id: string, party: string, label: string}[]} candidates
 * @param {object} aliases
 * @returns {{mapped: Map<contract_id, {id, confirmed, basis}>, proposals: object[], unmatched: object[]}}
 */
export function matchPredictit(contracts, candidates, aliases = {}) {
  const entries = Object.entries(aliases?.candidates ?? {});
  const byContract = new Map(
    entries.filter(([, e]) => e.predictit?.contract_id).map(([id, e]) => [e.predictit.contract_id, { id, confirmed: e.predictit.confirmed === true }]),
  );
  const mappedIds = new Set([...byContract.values()].map((v) => v.id));
  const byName = new Map();
  const bySurname = new Map();
  for (const c of candidates) {
    byName.set(`${c.party}|${normaliseName(c.label)}`, c.id);
    const k = `${c.party}|${surnameSlug(c.label)}`;
    bySurname.set(k, bySurname.has(k) ? null : c.id);
  }
  const contractSurnames = new Map();
  for (const c of contracts) {
    const k = `${c.party}|${surnameSlug(c.name)}`;
    contractSurnames.set(k, (contractSurnames.get(k) ?? 0) + 1);
  }

  const mapped = new Map();
  const proposals = [];
  const unmatched = [];
  for (const c of contracts) {
    const known = byContract.get(c.contract_id);
    if (known) {
      mapped.set(c.contract_id, { ...known, basis: "alias" });
      continue;
    }
    let id = byName.get(`${c.party}|${normaliseName(c.name)}`);
    let basis = "normalised_name";
    if (!id) {
      const sk = `${c.party}|${surnameSlug(c.name)}`;
      if (bySurname.get(sk) && contractSurnames.get(sk) === 1) { id = bySurname.get(sk); basis = "surname"; }
    }
    if (!id || mappedIds.has(id)) {
      unmatched.push(c);
      continue;
    }
    mappedIds.add(id);
    mapped.set(c.contract_id, { id, confirmed: false, basis });
    proposals.push({
      id,
      predictit: { contract_id: c.contract_id, name: c.name, confirmed: false, match_basis: basis },
    });
  }
  return { mapped, proposals, unmatched };
}
