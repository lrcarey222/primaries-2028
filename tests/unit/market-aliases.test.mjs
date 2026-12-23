/* lib/aliases.js — candidate ids and cross-venue matching (design section 3).
   Fictional ZZ names only. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../../lib/schema.js";
import { readYaml, paths } from "../../scripts/lib/io.js";
import {
  surnameSlug, firstNameSlug, normaliseName, assignIds, resolveMarkets, matchPredictit,
  aliasesSchema, checkAliases, CANDIDATE_ID_PATTERN,
} from "../../lib/aliases.js";

test("surnameSlug ports nomineeSlug: last name, upper case, letters only", () => {
  assert.equal(surnameSlug("Zara Zzalpha"), "ZZALPHA");
  assert.equal(surnameSlug("Z.Q. Zzo'brien"), "ZZOBRIEN");
  assert.equal(surnameSlug("Zara Zzalpha (fixture note)"), "ZZALPHA");
  assert.equal(surnameSlug(""), "UNKNOWN");
  assert.equal(surnameSlug(undefined), "UNKNOWN");
});

test("generational suffixes are appended, not used as the surname", () => {
  assert.equal(surnameSlug("Zed Q. Zzomega Jr."), "ZZOMEGA-JR");
  assert.equal(surnameSlug("Zed Zzomega III"), "ZZOMEGA-III");
  assert.notEqual(surnameSlug("Zed Zzomega Jr."), surnameSlug("Zack Zzother Jr."));
});

test("hyphenated surnames keep the hyphen; diacritics and quoted nicknames go", () => {
  assert.equal(surnameSlug("Zoe Zzdelta-Zzecho"), "ZZDELTA-ZZECHO");
  assert.equal(surnameSlug("Zoë Zzdeltà"), "ZZDELTA");
  assert.equal(surnameSlug("Zane 'The Zz' Zzbravo"), "ZZBRAVO");
  assert.equal(surnameSlug('Zane "Zz" Zzbravo'), "ZZBRAVO");
});

test("every slug produces an id the overrides schema and the id pattern accept", () => {
  for (const n of ["Zara Zzalpha", "Zed Q. Zzomega Jr.", "Zoe Zzdelta-Zzecho", "Zoë Zzdeltà"]) {
    assert.match(`D-${surnameSlug(n)}`, CANDIDATE_ID_PATTERN, n);
  }
});

test("normaliseName matches across punctuation, case and diacritics", () => {
  assert.equal(normaliseName("Z.Q. Zzalpha"), normaliseName("ZQ zzalpha"));
  assert.equal(normaliseName("Zoë  Zzdelta"), "zoe zzdelta");
  assert.equal(firstNameSlug("Zara Zzalpha"), "ZARA");
  assert.equal(firstNameSlug("Zzalpha"), "");
});

test("assignIds: the bare surname when free; first names for a same-batch collision", () => {
  const ids = assignIds([
    { key: "1", party: "D", name: "Zara Zzalpha" },
    { key: "2", party: "D", name: "Zelda Zzalpha" },
    { key: "3", party: "R", name: "Zane Zzalpha" },
  ]);
  assert.equal(ids.get("1"), "D-ZZALPHA-ZARA");
  assert.equal(ids.get("2"), "D-ZZALPHA-ZELDA");
  assert.equal(ids.get("3"), "R-ZZALPHA", "a different party does not collide");
});

test("assignIds never reassigns a taken id; a later namesake gets the first name, then a number", () => {
  const ids = assignIds([{ key: "9", party: "D", name: "Zelda Zzalpha" }], ["D-ZZALPHA"]);
  assert.equal(ids.get("9"), "D-ZZALPHA-ZELDA");
  const again = assignIds([{ key: "10", party: "D", name: "Zelda Zzalpha" }], ["D-ZZALPHA", "D-ZZALPHA-ZELDA"]);
  assert.equal(again.get("10"), "D-ZZALPHA-ZELDA-2");
});

const ALIASES = {
  version: 1,
  candidates: {
    "D-ZZALPHA": { party: "D", label: "Zara Zzalpha", confirmed: true, polymarket: { market_id: "900101", title: "Zara Zzalpha" } },
    "R-ZZBRAVO": { party: "R", label: "Zane Zzbravo", confirmed: false, predictit: { contract_id: 70201, name: "Zane Zzbravo", confirmed: true } },
  },
};

test("resolveMarkets: market_id first, then a prior lock, then the normalised label; newcomers are proposals", () => {
  const markets = [
    { market_id: "900101", party: "D", title: "Zara Zzalpha (renamed)" },
    { market_id: "900201", party: "R", title: "Zane Zzbravo" },
    { market_id: "900202", party: "R", title: "Zed Zzcharlie" },
    { market_id: "900102", party: "D", title: "Zoe Zzdelta" },
  ];
  const { ids, proposals, basis } = resolveMarkets(markets, ALIASES, [{ id: "R-ZZCHARLIE", market_id: "900202" }]);
  assert.equal(ids.get("900101"), "D-ZZALPHA");
  assert.equal(basis.get("900101"), "market_id");
  assert.equal(ids.get("900201"), "R-ZZBRAVO");
  assert.equal(basis.get("900201"), "normalised_name");
  assert.equal(ids.get("900202"), "R-ZZCHARLIE");
  assert.equal(ids.get("900102"), "D-ZZDELTA");
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].id, "D-ZZDELTA");
  assert.equal(proposals[0].entry.confirmed, false, "an automatic match is never confirmed");
  assert.equal(proposals[0].entry.polymarket.market_id, "900102");
});

test("matchPredictit: alias first, then name, then a surname unique on both sides — all unconfirmed unless the Chair said so", () => {
  const candidates = [
    { id: "D-ZZALPHA", party: "D", label: "Zara Zzalpha" },
    { id: "R-ZZBRAVO", party: "R", label: "Zane Zzbravo" },
    { id: "R-ZZCHARLIE", party: "R", label: "Zed Zzcharlie" },
  ];
  const contracts = [
    { contract_id: 70101, party: "D", name: "Zara Zzalpha" },
    { contract_id: 70201, party: "R", name: "Z. Bravo-Typo" },
    { contract_id: 70202, party: "R", name: "Z. Zzcharlie" },
    { contract_id: 70999, party: "D", name: "Nobody Zznone" },
  ];
  const { mapped, proposals, unmatched } = matchPredictit(contracts, candidates, ALIASES);
  assert.deepEqual(mapped.get(70201), { id: "R-ZZBRAVO", confirmed: true, basis: "alias" });
  assert.deepEqual(mapped.get(70101), { id: "D-ZZALPHA", confirmed: false, basis: "normalised_name" });
  assert.deepEqual(mapped.get(70202), { id: "R-ZZCHARLIE", confirmed: false, basis: "surname" });
  assert.deepEqual(unmatched.map((u) => u.contract_id), [70999]);
  assert.ok(proposals.every((p) => p.predictit.confirmed === false));
  assert.equal(proposals.length, 2);
});

test("matchPredictit: an ambiguous surname is not matched", () => {
  const candidates = [
    { id: "D-ZZALPHA-ZARA", party: "D", label: "Zara Zzalpha" },
    { id: "D-ZZALPHA-ZELDA", party: "D", label: "Zelda Zzalpha" },
  ];
  const { unmatched } = matchPredictit([{ contract_id: 1, party: "D", name: "Z. Zzalpha" }], candidates, {});
  assert.equal(unmatched.length, 1);
});

test("the shipped league/aliases.yml is valid and every confirmed entry is signed off", () => {
  // The daily job and the price lock add live proposals (confirmed: false), so
  // the file is not empty once the league is running; only the Chair confirms.
  const doc = readYaml(paths.league("aliases.yml"));
  assert.ok(validate(aliasesSchema, doc).ok);
  for (const [id, entry] of Object.entries(doc.candidates ?? {})) {
    if (entry.confirmed) assert.ok(entry.confirmed_by && entry.confirmed_at, `${id} is confirmed without a sign-off`);
  }
});

test("aliasesSchema rejects unknown keys, bad ids and a non-boolean confirmed", () => {
  assert.equal(validate(aliasesSchema, ALIASES).ok, true);
  assert.equal(validate(aliasesSchema, { version: 1, candidates: { "D-zz": { party: "D", label: "x", confirmed: false } } }).ok, false);
  assert.equal(validate(aliasesSchema, { version: 1, candidates: { "D-ZZALPHA": { party: "D", label: "x", confirmed: "yes" } } }).ok, false);
  assert.equal(validate(aliasesSchema, { version: 1, candidates: { "D-ZZALPHA": { party: "D", label: "x", confirmed: false, wat: 1 } } }).ok, false);
});

test("checkAliases catches a party mismatch and a market mapped twice", () => {
  const bad = {
    version: 1,
    candidates: {
      "D-ZZALPHA": { party: "R", label: "x", confirmed: true, polymarket: { market_id: "1", title: "x" } },
      "D-ZZDELTA": { party: "D", label: "y", confirmed: false, polymarket: { market_id: "1", title: "y" } },
    },
  };
  const r = checkAliases(bad);
  assert.equal(r.errors.length, 2);
  assert.equal(r.warnings.length, 1, "confirmed without confirmed_by/_at is a warning");
});
