/* ============================================================================
   FEASIBILITY — exact slot-filling by bipartite matching, and the cheapest way
   to do it.
   ----------------------------------------------------------------------------
   The sealed-bid resolver (lib/auction.js, docs/design.md section 5) needs one
   question answered exactly, many times per ballot:

     "If this delegate wins this lot, what is the cheapest set of unsold lots
      that would still satisfy their party_min and holdings.min?"

   That is cheapestCompletion(). Its answer caps the delegate's bid:
   maxBid = cash - cheapestCompletion.

   THE METHOD
   ----------
   Requirements are SLOTS: one slot per missing stake of a given party (party_min)
   and one "any open party" slot per further missing stake (holdings.min). A lot
   may fit several slots, and which one it "uses" changes what is left, so greedy
   assignment by slot gets it wrong. Which lots can fill which slots is bipartite
   matching (Kuhn's augmenting paths, exact, tiny at this size).

   For the CHEAPEST filling: the sets of lots that can be matched into the slots
   form a transversal matroid, and for a matroid the greedy algorithm is exact —
   walk the lots from cheapest to dearest and keep a lot whenever it increases
   the size of the maximum matching. The result is a minimum-cost set among those
   filling as many slots as possible. When every slot can be filled, that is the
   cheapest completion; when some cannot, it is the cheapest way to fill the rest,
   and `unfilled` says how many are beyond reach.

   A slot is { id, classes: [...] } and an asset is { id, class, cost }. The
   matching does not care what a class means; lib/auction.js uses parties.
   ============================================================================ */

/** May `asset` occupy `slot`? A slot lists the classes (parties) it accepts. */
export function slotAccepts(slot, asset) {
  return slot.classes.includes(asset.class);
}

/* --------------------------------------------------------------------------
   Bipartite matching (Kuhn's algorithm)
   -------------------------------------------------------------------------- */

/**
 * Maximum matching between slots and assets.
 * @param {number[][]} candidates  candidates[slotIndex] = array of asset indices
 * @param {number} assetCount
 * @returns {number[]} matchOfSlot, -1 where unmatched
 */
export function maximumMatching(candidates, assetCount) {
  const matchOfAsset = new Array(assetCount).fill(-1);
  const matchOfSlot = new Array(candidates.length).fill(-1);

  const augment = (slot, seen) => {
    for (const asset of candidates[slot]) {
      if (seen[asset]) continue;
      seen[asset] = true;
      if (matchOfAsset[asset] === -1 || augment(matchOfAsset[asset], seen)) {
        matchOfAsset[asset] = slot;
        matchOfSlot[slot] = asset;
        return true;
      }
    }
    return false;
  };

  for (let slot = 0; slot < candidates.length; slot++) {
    augment(slot, new Array(assetCount).fill(false));
  }
  return matchOfSlot;
}

/** Size of the maximum matching of `slots` into `assets`. */
function matchingSize(slots, assets) {
  const candidates = slots.map((s) => {
    const out = [];
    for (let a = 0; a < assets.length; a++) if (slotAccepts(s, assets[a])) out.push(a);
    return out;
  });
  return maximumMatching(candidates, assets.length).filter((m) => m !== -1).length;
}

/* --------------------------------------------------------------------------
   Cheapest completion
   -------------------------------------------------------------------------- */

/**
 * The cheapest set of assets that fills as many of `slots` as possible.
 *
 * Exact (matroid greedy over a transversal matroid, see the header). Ties in
 * cost are broken by asset id so the answer never depends on input order.
 * Costs are summed as given; lib/auction.js passes integers (micro-Favors) so the
 * sum is exact.
 *
 * @param {{slots: {id: string, classes: string[]}[], assets: {id: string, class: string, cost: number}[]}} args
 * @returns {{feasible: boolean, filled: number, unfilled: number, cost: number, picks: object[]}}
 *   feasible  every slot can be filled
 *   picks     the chosen assets, cheapest first
 */
export function cheapestCompletion({ slots, assets }) {
  if (slots.length === 0) return { feasible: true, filled: 0, unfilled: 0, cost: 0, picks: [] };

  const ordered = [...assets].sort((a, b) => a.cost - b.cost || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const picks = [];
  let size = 0;
  for (const asset of ordered) {
    if (size === slots.length) break;
    if (!slots.some((s) => slotAccepts(s, asset))) continue;
    const trial = matchingSize(slots, [...picks, asset]);
    if (trial > size) {
      picks.push(asset);
      size = trial;
    }
  }
  const cost = picks.reduce((t, a) => t + a.cost, 0);
  return { feasible: size === slots.length, filled: size, unfilled: slots.length - size, cost, picks };
}
