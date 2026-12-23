/* Demo data for My Team (open the page with ?demo). FICTIONAL teams and
   candidates only: the reserved ZZ prefix, made-up names and made-up prices.
   This is never loaded unless the URL asks for it, the page says DEMO in large
   letters when it is, and a demo page never signs in or sends anything: its
   claims and trades stay in this browser tab.

   The demo is set in the claim window of week 6, so the waiver and trade
   panels are open whatever today's date is. The shapes are those of
   generated/state.js (STATE) and generated/pool.js (POOL). Rosters have no
   slots and differ in size; each holds at least one of each party. FAAB is
   what each team kept from the auction, after its waiver claims. The demo
   team's roster is full, so every claim it files must name a drop; it has an
   uneven offer (two for one) and a cash offer (dollars for one candidate, the
   Chair's decision of 2026-12-08) waiting in its inbox. */

const NAMES = {
  "D-ZZALPHA": "Zara Alpha", "D-ZZBRAVO": "Zeb Bravo", "D-ZZCHARLIE": "Zoe Charlie", "D-ZZDELTA": "Zack Delta",
  "D-ZZECHO": "Zia Echo", "D-ZZFOXTROT": "Zane Foxtrot", "D-ZZGOLF": "Zola Golf", "D-ZZHOTEL": "Zed Hotel",
  "D-ZZINDIA": "Zuri India", "D-ZZJULIET": "Zion Juliet", "D-ZZKILO": "Zelda Kilo", "D-ZZLIMA": "Zev Lima",
  "D-ZZMIKE": "Zina Mike", "D-ZZNOVEMBER": "Zak November", "D-ZZOSCAR": "Zuzu Oscar",
  "R-ZZALPHA": "Zeke Alpha", "R-ZZBRAVO": "Zora Bravo", "R-ZZCHARLIE": "Zoltan Charlie", "R-ZZDELTA": "Zita Delta",
  "R-ZZECHO": "Zander Echo", "R-ZZFOXTROT": "Zelia Foxtrot", "R-ZZGOLF": "Zuber Golf", "R-ZZHOTEL": "Zinnia Hotel",
  "R-ZZINDIA": "Zephyr India", "R-ZZJULIET": "Zoya Juliet", "R-ZZKILO": "Zebulon Kilo", "R-ZZLIMA": "Zadie Lima",
  "R-ZZMIKE": "Zev Mike", "R-ZZNOVEMBER": "Zyla November", "R-ZZOSCAR": "Zorro Oscar", "R-ZZPAPA": "Zelig Papa",
};

/* [candidate, price at the last lock, last week's points (whole points: 10,000 x
   the price change), since week, via]. Head-to-head totals are 260 a win, 130 a tie. */
const ROSTERS = {
  m1: [["D-ZZALPHA", 0.312, 240, 1, "draft"], ["R-ZZBRAVO", 0.284, 110, 1, "draft"], ["D-ZZFOXTROT", 0.061, -80, 1, "draft"], ["D-ZZKILO", 0.018, 20, 1, "draft"], ["R-ZZHOTEL", 0.044, 30, 4, "waiver"]],
  m2: [["D-ZZBRAVO", 0.205, -160, 1, "draft"], ["R-ZZALPHA", 0.331, 300, 1, "draft"], ["D-ZZGOLF", 0.049, 0, 1, "draft"], ["R-ZZLIMA", 0.006, 10, 3, "trade"]],
  m3: [
    ["D-ZZHOTEL", 0.008, -90, 1, "draft"], ["R-ZZCHARLIE", 0.118, -210, 1, "draft"], ["D-ZZCHARLIE", 0.142, 90, 1, "draft"], ["R-ZZFOXTROT", 0.066, 70, 1, "draft"],
    ["D-ZZINDIA", 0.029, -10, 1, "draft"], ["R-ZZMIKE", 0.007, 0, 1, "draft"], ["R-ZZINDIA", 0.005, 0, 1, "draft"], ["D-ZZLIMA", 0.009, 10, 5, "waiver"],
  ],
  m4: [["D-ZZDELTA", 0.097, 140, 1, "draft"], ["R-ZZDELTA", 0.091, 50, 1, "draft"], ["D-ZZJULIET", 0.024, -10, 1, "draft"]],
  m5: [["D-ZZECHO", 0.083, -60, 1, "draft"], ["R-ZZECHO", 0.079, 180, 1, "draft"], ["D-ZZMIKE", 0.004, -10, 1, "draft"], ["R-ZZJULIET", 0.027, 0, 2, "waiver"]],
  m6: [["D-ZZOSCAR", 0.021, 30, 1, "draft"], ["R-ZZOSCAR", 0.053, -40, 1, "draft"], ["R-ZZPAPA", 0.015, 20, 1, "draft"]],
};

const TEAMS = [
  { id: "m1", name: "The Smoke-Filled Room", faab: 4, totals: { total: 2160, moves: 1240, dividends: 140, h2h: 780 }, record: { w: 3, l: 2, t: 0 }, rank: 1 },
  { id: "m2", name: "Brokered Convention", faab: 11, totals: { total: 1660, moves: 1010, dividends: 0, h2h: 650 }, record: { w: 2, l: 2, t: 1 }, rank: 2 },
  { id: "m3", name: "Favourite Sons", faab: 9, totals: { total: 900, moves: 380, dividends: 0, h2h: 520 }, record: { w: 2, l: 3, t: 0 }, rank: 3 },
  { id: "m4", name: "Late Entrants", faab: 38, totals: { total: 440, moves: -80, dividends: 0, h2h: 520 }, record: { w: 2, l: 3, t: 0 }, rank: 4 },
  { id: "m5", name: "Credentials Committee", faab: 23, totals: { total: -20, moves: -410, dividends: 0, h2h: 390 }, record: { w: 1, l: 3, t: 1 }, rank: 5 },
  { id: "m6", name: "Dark Horses", faab: 61, totals: { total: -280, moves: -540, dividends: 0, h2h: 260 }, record: { w: 1, l: 4, t: 0 }, rank: 6 },
];

/* Free agents at the last lock: [candidate, price]. */
const FREE = [["D-ZZNOVEMBER", 0.034], ["R-ZZKILO", 0.041], ["R-ZZGOLF", 0.012], ["R-ZZNOVEMBER", 0.003]];

const party = (id) => id.slice(0, 1);

export const DEMO = {
  // Inside week 6's claim window (Saturday after lock 5 to Friday 21:00 ET).
  now: "2027-02-16T12:00",
  week: 6,
  team: "m3",
  state: {
    week: 6,
    phase: "claiming",
    teams: TEAMS.map((t) => ({
      ...t,
      roster: ROSTERS[t.id].map(([candidate, price, pts, since, via]) => ({
        candidate, party: party(candidate), since_week: since, via, price, week_points: pts,
      })),
    })),
    matchups: { current: { k: 6, pairs: [["m1", "m4"], ["m2", "m5"], ["m3", "m6"]], bye: null }, last: null, median: "median" },
    trades_pending: [],
  },
  pool: {
    week: 5,
    candidates: [
      ...FREE.map(([id, p]) => ({ id, party: party(id), label: NAMES[id], p, eligible: true, team: null, free_agent: true })),
      ...Object.entries(ROSTERS).flatMap(([team, list]) => list.map(([id, p]) => ({ id, party: party(id), label: NAMES[id], p, eligible: true, team, free_agent: false }))),
    ],
  },
  // Offers waiting in the demo team's inbox (six dollars for one Republican;
  // one Republican for a Republican and a Democrat: two for one, which leaves
  // the demo team room to claim without a drop), and one it has sent (one
  // Democrat for another).
  inbox: {
    "m6-9a8b7c6d": { from: "m6", to: "m3", at: null, terms: "id: m6-9a8b7c6d\nweek: 6\nfrom: m6\nto: m3\nfrom_gives: {candidates: [], faab: 6}\nto_gives: {candidates: [R-ZZMIKE], faab: 0}" },
    "m1-5e6f7a8b": { from: "m1", to: "m3", at: null, terms: "id: m1-5e6f7a8b\nweek: 6\nfrom: m1\nto: m3\nfrom_gives: {candidates: [R-ZZHOTEL], faab: 0}\nto_gives: {candidates: [D-ZZLIMA, R-ZZFOXTROT], faab: 0}" },
  },
  sent: {
    "m3-0c1d2e3f": { to: "m5", offer: { from: "m3", to: "m5", at: null, terms: "id: m3-0c1d2e3f\nweek: 6\nfrom: m3\nto: m5\nfrom_gives: {candidates: [D-ZZCHARLIE], faab: 0}\nto_gives: {candidates: [D-ZZECHO], faab: 0}" } },
  },
};
