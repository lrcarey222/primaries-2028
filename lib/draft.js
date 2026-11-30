/* ============================================================================
   SEEDED ORDER — deterministic pseudo-randomness and shuffles.
   ----------------------------------------------------------------------------
   Pure. No clock and no Math.random: every random-looking choice is derived from
   a seed, and the seed from public text. Everyone recomputing it gets the SAME
   answer with no synchronisation, so "it was random" never has to be taken on
   trust.

   Superdelegates uses this for the sealed-bid tie-break (docs/design.md section 5:
   seed = sha256 of all commitment hashes, sorted and concatenated, fed through
   seedFrom, then a seeded shuffle of the delegate ids that lib/auction.js uses
   for ties and for the pass-2 fill order) and the final coin-flip tiebreak
   (section 7). The pick-order helpers that used to live here went with the live
   draft room. The file keeps its name because docs/design.md refers to it.
   ============================================================================ */

const FNV_OFFSET = 2166136261; // literal-ok: FNV-1a 32-bit offset basis
const FNV_PRIME = 16777619; // literal-ok: FNV-1a 32-bit prime
const U32 = 4294967296; // literal-ok: 2^32, for mapping a 32-bit int into [0,1)
const MIX_A = 1597334677; // literal-ok: mixing constant, xorshift-multiply
const SHIFT_13 = 13; // literal-ok: xorshift displacement
const SHIFT_17 = 17; // literal-ok: xorshift displacement
const SHIFT_5 = 5; // literal-ok: xorshift displacement

/** FNV-1a. Same string always gives the same seed, on every client. */
export function seedFrom(text) {
  let h = FNV_OFFSET;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME);
  }
  return h >>> 0;
}

/** xorshift32. Deterministic, adequate for shuffling eight names. */
export function makeRng(seed) {
  let state = seed >>> 0 || FNV_OFFSET;
  return () => {
    state ^= state << SHIFT_13;
    state >>>= 0;
    state ^= state >>> SHIFT_17;
    state ^= state << SHIFT_5;
    state >>>= 0;
    return (Math.imul(state, MIX_A) >>> 0) / U32;
  };
}

/** Fisher-Yates, driven by the seeded generator. Does not mutate the input. */
export function seededShuffle(items, seed) {
  const out = [...items];
  const rng = makeRng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
