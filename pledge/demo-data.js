/* Demo data for the Pledge Card (open the page with ?demo). FICTIONAL candidates
   only: the reserved ZZ prefix, made-up names and made-up prices. This is never
   loaded unless the URL asks for it, and the page says DEMO in large letters
   when it is. */
export const DEMO = {
  // A mid-season ballot, so the demo shows delegate dividends: the contests on
  // the configured calendar that this ballot's stakes are held over (at the
  // Seventh Ballot these include Democratic early states, so the demo also
  // shows the Early state placard and the early-state bonus line).
  ballot: 7,
  open_parties: ["D", "R"],
  candidates: [
    { candidate: "D-ZZALPHA", party: "D", name: "Zara Alpha", p_lock: 0.221, lots: 2 },
    { candidate: "D-ZZCHARLIE", party: "D", name: "Zoe Charlie", p_lock: 0.15, lots: 2 },
    { candidate: "D-ZZECHO", party: "D", name: "Zack Echo", p_lock: 0.08, lots: 2 },
    { candidate: "D-ZZFOXTROT", party: "D", name: "Zia Foxtrot", p_lock: 0.04, lots: 2 },
    { candidate: "D-ZZGOLF", party: "D", name: "Zeb Golf", p_lock: 0.02, lots: 2 },
    { candidate: "R-ZZBRAVO", party: "R", name: "Zeke Bravo", p_lock: 0.35, lots: 2 },
    { candidate: "R-ZZDELTA", party: "R", name: "Zelda Delta", p_lock: 0.18, lots: 2 },
    { candidate: "R-ZZINDIA", party: "R", name: "Zane India", p_lock: 0.09, lots: 2 },
    { candidate: "R-ZZJULIET", party: "R", name: "Zuri Juliet", p_lock: 0.05, lots: 2 },
    { candidate: "R-ZZLIMA", party: "R", name: "Zora Lima", p_lock: 0.015, lots: 2 },
  ],
  // Ids only: pledge.js replaces each value with config economy.starting_wealth
  // (a demo convenience, whatever the ballot).
  wealth: { m1: 0, m2: 0, m3: 0, m4: 0, m5: 0, m6: 0, m7: 0, m8: 0 },
};
