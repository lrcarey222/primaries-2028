/* ============================================================================
   CLUSTER — collapse republications of one story into one cluster.
   ----------------------------------------------------------------------------
   Pure. No clock (the window is passed in), no network, no LLM.

   One wire story republished by thirty outlets is ONE story on The Wire, carried
   by thirty outlets. Collapsing it is done here, without the model, on a rule a
   human can check (near-identical headlines about the same candidate inside a
   time window). Only the surviving clusters are sent to lib/classify.js for a
   tag, which is also what keeps the tagging bill small.

   News is context and never scores (docs/design.md section 9). The outlet count
   orders The Wire; it decides nothing else.
   ============================================================================ */

/* --------------------------------------------------------------------------
   Normalisation and similarity
   -------------------------------------------------------------------------- */

/** Lowercase, strip punctuation, drop the publisher suffix wire stories carry. */
export function normaliseHeadline(text) {
  return String(text ?? "")
    .replace(/\s+[-|—]\s+[^-|—]{2,40}$/u, "") // literal-ok: publisher suffix length bounds
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "for", "with",
  "as", "at", "by", "from", "is", "are", "was", "were", "be", "been", "it",
  "this", "that", "his", "her", "its", "their", "he", "she", "they",
]);

export function tokenSet(text) {
  return new Set(normaliseHeadline(text).split(" ").filter((w) => w && !STOPWORDS.has(w)));
}

/** Jaccard similarity over content words. 1 = identical, 0 = nothing shared. */
export function similarity(a, b) {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (A.size === 0 || B.size === 0) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / (A.size + B.size - shared);
}

/* --------------------------------------------------------------------------
   Windows
   -------------------------------------------------------------------------- */

const MS_PER_HOUR = 3600000; // literal-ok: milliseconds in an hour

export function hoursBetween(a, b) {
  return Math.abs(Date.parse(a) - Date.parse(b)) / MS_PER_HOUR;
}

/* --------------------------------------------------------------------------
   Stage 1 — dedupe
   -------------------------------------------------------------------------- */

/**
 * Collapse near-identical headlines about the same subject inside the window.
 *
 * Single-link agglomeration: an item joins a group if it is similar enough to ANY
 * member, not merely to the first. A wire story rewritten twice down a chain of
 * outlets still forms one group, which is the behaviour we want and what a
 * compare-to-representative-only approach gets wrong.
 *
 * Returns groups, each with a representative (the earliest item, so the cluster
 * is timestamped when the story broke rather than when it was last republished).
 */
export function dedupe(items, { windowHours, threshold }) {
  const bySubject = new Map();
  for (const item of items) {
    if (!bySubject.has(item.subject)) bySubject.set(item.subject, []);
    bySubject.get(item.subject).push(item);
  }

  const groups = [];
  for (const [subject, subjectItems] of bySubject) {
    // Date first; then id, so items stamped in the same second order the same
    // way on every run.
    const sorted = [...subjectItems].sort(
      (a, b) => String(a.date).localeCompare(String(b.date)) || String(a.id ?? "").localeCompare(String(b.id ?? "")),
    );
    const open = [];

    for (const item of sorted) {
      const match = open.find(
        (g) =>
          hoursBetween(g.items[0].date, item.date) <= windowHours &&
          g.items.some((existing) => similarity(existing.title, item.title) >= threshold),
      );
      if (match) {
        match.items.push(item);
        match.outlets.add(outletOf(item));
      } else {
        open.push({
          subject,
          items: [item],
          outlets: new Set([outletOf(item)]),
        });
      }
    }
    groups.push(...open);
  }

  return groups.map((g) => {
    const representative = g.items[0];
    const first = representative.date;
    return {
      id: clusterId(g.subject, first, representative.url ?? representative.id ?? representative.title),
      subject: g.subject,
      representative,
      items: g.items,
      // How widely a story was carried: orders The Wire, never scores.
      outlets: [...g.outlets].sort(),
      outlet_count: g.outlets.size,
      first_seen: first,
      last_seen: g.items[g.items.length - 1].date,
    };
  });
}

/** An outlet is a publishing domain; the same site twice is one outlet. */
export function outletOf(item) {
  return String(item.domain ?? item.outlet ?? "unknown").toLowerCase();
}

/* --------------------------------------------------------------------------
   Stable ids and ranking
   -------------------------------------------------------------------------- */

const FNV_OFFSET = 0x811c9dc5; // literal-ok: FNV-1a 32-bit offset basis
const FNV_PRIME = 0x01000193; // literal-ok: FNV-1a 32-bit prime
const HEX = 16; // literal-ok: hexadecimal radix
const HASH_WIDTH = 8; // literal-ok: 32 bits as zero-padded hex

/** FNV-1a over a string. Not cryptographic; a short stable fingerprint for ids. */
export function fingerprint(text) {
  let h = FNV_OFFSET;
  for (const ch of String(text ?? "")) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h.toString(HEX).padStart(HASH_WIDTH, "0");
}

/* A cluster id must be stable across re-runs: the tag cache and the site link to
   it. Derived from the subject, the moment the story broke and the story's first
   article, never from array position. */
export function clusterId(subject, firstSeen, representativeKey) {
  const stamp = String(firstSeen ?? "").replace(/[^0-9]/g, "").slice(0, 12); // literal-ok: YYYYMMDDHHMM
  const slug = String(subject ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  return `${slug}-${stamp}-${fingerprint(representativeKey)}`;
}

/**
 * The Wire's order: most outlets first (how widely a story was carried), then
 * the most recent, then id so the order is total and re-runs are identical.
 * Coverage volume orders the feed; it never scores anything.
 */
export function rankClusters(clusters) {
  return [...clusters].sort(
    (a, b) =>
      (b.outlet_count ?? 0) - (a.outlet_count ?? 0) ||
      String(b.last_seen ?? "").localeCompare(String(a.last_seen ?? "")) ||
      String(a.id ?? "").localeCompare(String(b.id ?? "")),
  );
}

/* --------------------------------------------------------------------------
   Reporting
   -------------------------------------------------------------------------- */

/** How much the dedupe stage actually collapsed — the 40x check. */
export function dedupeStats(items, groups) {
  const bySubject = new Map();
  for (const i of items) bySubject.set(i.subject, (bySubject.get(i.subject) ?? 0) + 1);
  const counts = [...bySubject.values()];
  return {
    items: items.length,
    groups: groups.length,
    collapsed: items.length - groups.length,
    ratio: groups.length ? Number((items.length / groups.length).toFixed(2)) : 0, // literal-ok: display precision
    busiest_subject_items: counts.length ? Math.max(...counts) : 0,
    quietest_subject_items: counts.length ? Math.min(...counts) : 0,
  };
}
