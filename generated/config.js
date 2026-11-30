/* GENERATED FILE — DO NOT EDIT.
   Written by scripts/01_build_config_bundle.mjs from config/*.yml.
   Edit the YAML and re-run `npm run bundle`. Any edit here is overwritten.

   config digest: 30894832e259a97cdfeecc9a87c06010ca6b07f5cdd40dfd057d4b41b1509d17
*/
export const CONFIG = {
  "league": {
    "league": {
      "name": "Superdelegates",
      "season": 2028,
      "status": "setup",
      "commissioner_title": "the Chair",
      "commissioner": null
    },
    "managers": {
      "min": 6,
      "max": 9,
      "expected": 8
    },
    "parties": [
      "D",
      "R"
    ],
    "holdings": {
      "min": 2,
      "max": 3,
      "party_min": 1
    },
    "cards": {
      "max_bids": 8
    },
    "calendar": {
      "timezone": "America/New_York",
      "lock_weekday": "friday",
      "defaults": {
        "commit_after_lock_days": 2,
        "commit_time": "21:00",
        "reveal_after_commit_days": 1,
        "reveal_time": "21:00"
      },
      "ballots": [
        {
          "label": "First Ballot",
          "price_lock": "2026-12-11",
          "commit_deadline": "2026-12-13T21:00",
          "reveal_deadline": "2026-12-14T21:00",
          "status": "proposed"
        },
        {
          "label": "Second Ballot",
          "price_lock": "2027-02-12",
          "commit_deadline": "2027-02-14T21:00",
          "reveal_deadline": "2027-02-15T21:00",
          "status": "proposed"
        },
        {
          "label": "Third Ballot",
          "price_lock": "2027-04-23",
          "commit_deadline": "2027-04-25T21:00",
          "reveal_deadline": "2027-04-26T21:00",
          "status": "proposed"
        },
        {
          "label": "Fourth Ballot",
          "price_lock": "2027-07-23",
          "commit_deadline": "2027-07-25T21:00",
          "reveal_deadline": "2027-07-26T21:00",
          "status": "proposed"
        },
        {
          "label": "Fifth Ballot",
          "price_lock": "2027-10-22",
          "commit_deadline": "2027-10-24T21:00",
          "reveal_deadline": "2027-10-25T21:00",
          "status": "proposed"
        },
        {
          "label": "Sixth Ballot",
          "price_lock": "2028-01-07",
          "commit_deadline": "2028-01-09T21:00",
          "reveal_deadline": "2028-01-10T21:00",
          "status": "proposed"
        },
        {
          "label": "Seventh Ballot",
          "price_lock": "2028-02-04",
          "commit_deadline": "2028-02-06T21:00",
          "reveal_deadline": "2028-02-07T21:00",
          "status": "proposed"
        },
        {
          "label": "Eighth Ballot",
          "price_lock": "2028-03-03",
          "commit_deadline": "2028-03-05T21:00",
          "reveal_deadline": "2028-03-06T21:00",
          "status": "proposed"
        },
        {
          "label": "Ninth Ballot",
          "price_lock": "2028-03-24",
          "commit_deadline": "2028-03-26T21:00",
          "reveal_deadline": "2028-03-27T21:00",
          "status": "proposed"
        },
        {
          "label": "Tenth Ballot",
          "price_lock": "2028-05-19",
          "commit_deadline": "2028-05-21T21:00",
          "reveal_deadline": "2028-05-22T21:00",
          "status": "proposed",
          "parties": [
            "D",
            "R"
          ]
        }
      ],
      "events": [
        {
          "id": "dem_south_carolina",
          "label": "Democratic primary, South Carolina",
          "kind": "contest",
          "party": "D",
          "date": "2028-01-22",
          "status": "confirmed",
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_nevada",
          "label": "Democratic caucuses, Nevada",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-01",
          "status": "confirmed",
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_new_hampshire",
          "label": "Democratic primary, New Hampshire",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-08",
          "status": "confirmed",
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_new_mexico",
          "label": "Democratic primary, New Mexico",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-15",
          "status": "confirmed",
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_michigan",
          "label": "Democratic primary, Michigan",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-22",
          "status": "confirmed",
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_virginia",
          "label": "Democratic primary, Virginia",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-29",
          "status": "confirmed",
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "gop_iowa",
          "label": "Republican caucuses, Iowa",
          "kind": "contest",
          "party": "R",
          "date": null,
          "status": "tbd",
          "note": "First in the Republican order (order confirmed); date not yet set, expected January 2028."
        },
        {
          "id": "super_tuesday",
          "label": "Super Tuesday",
          "kind": "contest",
          "party": null,
          "date": "2028-03-07",
          "status": "confirmed",
          "note": "Date confirmed; the participating states are still proposed."
        },
        {
          "id": "dnc_convention",
          "label": "Democratic National Convention",
          "kind": "convention",
          "party": "D",
          "date": "2028-08-07",
          "date_end": "2028-08-10",
          "status": "confirmed",
          "note": "Dates confirmed; host city to be announced."
        },
        {
          "id": "rnc_convention",
          "label": "Republican National Convention",
          "kind": "convention",
          "party": "R",
          "date": null,
          "status": "tbd",
          "note": "Host city confirmed as Houston; dates to be announced."
        }
      ]
    }
  },
  "scoring": {
    "meta": {
      "version": "0.1.0",
      "tuned": false
    },
    "market": {
      "scoring_source": "polymarket_clob",
      "crosscheck_source": "predictit",
      "window_days": 7,
      "min_valid_days": 4,
      "trim": 1,
      "price_precision": 0.001,
      "crosscheck_abs": 0.02,
      "crosscheck_rel": 0.25,
      "polymarket_events": {
        "D": "democratic-presidential-nominee-2028",
        "R": "republican-presidential-nominee-2028"
      },
      "predictit_match": {
        "D": [
          "2028",
          "democratic",
          "nomin"
        ],
        "R": [
          "2028",
          "republican",
          "nomin"
        ]
      },
      "history_fidelity_minutes": 1440,
      "history_max_range_days": 14
    },
    "pool": {
      "pool_floor": 0.01,
      "min_listing_age_days": 14,
      "listing_lookback_days": 90,
      "spread_abs": 0.01,
      "spread_rel": 0.5,
      "min_volume": 10000
    },
    "auction": {
      "lot_contracts": 100,
      "bid_tick": 0.1
    },
    "economy": {
      "starting_wealth": 100,
      "stipend": 5,
      "cash_carry_rate": 1
    },
    "endgame": {
      "presumptive_threshold": 0.9,
      "settlement_payout": 1,
      "tiebreak_seed": "superdelegates-tiebreak"
    },
    "awards": {
      "dark_horse_reserve_share": 0.05,
      "floor_fight_min_bids": 2
    },
    "news": {
      "scored": false,
      "tags": [
        "launch",
        "exploratory",
        "endorsement",
        "poll",
        "fundraising",
        "debate",
        "early_state_travel",
        "staff",
        "legal",
        "withdrawal",
        "other"
      ],
      "why_moved_threshold": 0.03,
      "why_moved_window_days": 7,
      "why_moved_top_clusters": 3,
      "gdelt_delay_ms": 5000,
      "gdelt_max_records": 75,
      "gdelt_lookback_days": 2,
      "cluster_window_hours": 72,
      "cluster_similarity": 0.7,
      "classify_batch_size": 10,
      "wire_window_days": 30,
      "wire_feed_size": 10,
      "attention_days": 30
    },
    "briefing": {
      "weekly_words": {
        "min": 300,
        "max": 600
      },
      "daily_note_max_words": 45,
      "report_max_tokens": 8000,
      "llm": {
        "model": "claude-opus-5",
        "determinism": "cached_classifications",
        "effort": "low",
        "max_tokens": 2000,
        "log_reasoning": true,
        "fallback_when_unavailable": "keyword_rules",
        "min_confidence": 0.6
      }
    },
    "calibration": {
      "synthetic_seasons": 2000,
      "seed": "superdelegates-calibration",
      "daily_sigma_logit": 0.08,
      "simulation": {
        "field_size": 10,
        "late_entrants_per_ballot": 0.3,
        "dropout_per_ballot": 0.08,
        "initial_spread_logit": 0.6,
        "concentration_end": 4,
        "quote_half_spread": 0.004,
        "bots": [
          "steady",
          "overbidder",
          "hoarder",
          "chalk",
          "longshot",
          "steady",
          "idle",
          "chalk",
          "overbidder"
        ]
      },
      "targets": {
        "idle_strategy_win_share": {
          "max": 0.05
        },
        "stipend_share_of_final_wealth": {
          "min": 0.05,
          "max": 0.35
        },
        "premium_share_of_spend": {
          "min": 0.02,
          "max": 0.25
        },
        "settlement_share_of_final_wealth": {
          "min": 0.2,
          "max": 0.6
        },
        "gini_after_ballot_5": {
          "max": 0.3
        },
        "last_after_ballot_5_wins": {
          "min": 0.02
        },
        "supply_failure_share_at_max_managers": {
          "max": 0.02
        }
      }
    }
  },
  "sources": {
    "meta": {
      "version": "1.0.0",
      "last_reviewed": "2026-11-29",
      "reviewed_by": "the Chair"
    },
    "sources": {
      "polymarket_gamma": {
        "label": "Polymarket (Gamma API, market metadata)",
        "kind": "probability",
        "role": "scoring",
        "status": "verified",
        "access": "free",
        "cadence": "at_lock"
      },
      "polymarket_clob": {
        "label": "Polymarket (CLOB API, price history and quotes)",
        "kind": "probability",
        "role": "scoring",
        "status": "verified",
        "access": "free",
        "cadence": "at_lock"
      },
      "predictit": {
        "label": "PredictIt (public market data feed)",
        "kind": "probability",
        "role": "crosscheck",
        "status": "needs_verification",
        "access": "free",
        "cadence": "daily"
      },
      "kalshi": {
        "label": "Kalshi",
        "kind": "probability",
        "role": "scoring",
        "status": "blocked",
        "access": "account",
        "cadence": "continuous"
      },
      "gdelt": {
        "label": "GDELT DOC 2.0 API",
        "kind": "news",
        "role": "context",
        "status": "verified",
        "access": "free",
        "cadence": "daily"
      },
      "fec": {
        "label": "FEC API (openFEC)",
        "kind": "fundamentals",
        "role": "context",
        "status": "verified",
        "access": "account",
        "cadence": "daily"
      },
      "wikipedia_pageviews": {
        "label": "Wikimedia pageviews API",
        "kind": "attention",
        "role": "context",
        "status": "needs_verification",
        "access": "free",
        "cadence": "daily"
      },
      "commissioner_manual": {
        "label": "The Chair's manual entry",
        "kind": "results",
        "role": "results",
        "status": "verified",
        "access": "free",
        "cadence": "irregular"
      }
    }
  },
  "firebase": {
    "enabled": false,
    "root": "superdelegates",
    "web": null,
    "auth": {
      "method": "email_link",
      "continue_url": null
    }
  },
  "season": {
    "timezone": "America/New_York",
    "ballots": [
      {
        "ballot": 1,
        "tag": "01",
        "label": "First Ballot",
        "status": "proposed",
        "lock_date": "2026-12-11",
        "price_lock": "2026-12-11T23:59",
        "locks_at": "2026-12-12T00:00",
        "commit_deadline": "2026-12-13T21:00",
        "reveal_deadline": "2026-12-14T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 2,
        "tag": "02",
        "label": "Second Ballot",
        "status": "proposed",
        "lock_date": "2027-02-12",
        "price_lock": "2027-02-12T23:59",
        "locks_at": "2027-02-13T00:00",
        "commit_deadline": "2027-02-14T21:00",
        "reveal_deadline": "2027-02-15T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 3,
        "tag": "03",
        "label": "Third Ballot",
        "status": "proposed",
        "lock_date": "2027-04-23",
        "price_lock": "2027-04-23T23:59",
        "locks_at": "2027-04-24T00:00",
        "commit_deadline": "2027-04-25T21:00",
        "reveal_deadline": "2027-04-26T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 4,
        "tag": "04",
        "label": "Fourth Ballot",
        "status": "proposed",
        "lock_date": "2027-07-23",
        "price_lock": "2027-07-23T23:59",
        "locks_at": "2027-07-24T00:00",
        "commit_deadline": "2027-07-25T21:00",
        "reveal_deadline": "2027-07-26T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 5,
        "tag": "05",
        "label": "Fifth Ballot",
        "status": "proposed",
        "lock_date": "2027-10-22",
        "price_lock": "2027-10-22T23:59",
        "locks_at": "2027-10-23T00:00",
        "commit_deadline": "2027-10-24T21:00",
        "reveal_deadline": "2027-10-25T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 6,
        "tag": "06",
        "label": "Sixth Ballot",
        "status": "proposed",
        "lock_date": "2028-01-07",
        "price_lock": "2028-01-07T23:59",
        "locks_at": "2028-01-08T00:00",
        "commit_deadline": "2028-01-09T21:00",
        "reveal_deadline": "2028-01-10T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 7,
        "tag": "07",
        "label": "Seventh Ballot",
        "status": "proposed",
        "lock_date": "2028-02-04",
        "price_lock": "2028-02-04T23:59",
        "locks_at": "2028-02-05T00:00",
        "commit_deadline": "2028-02-06T21:00",
        "reveal_deadline": "2028-02-07T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 8,
        "tag": "08",
        "label": "Eighth Ballot",
        "status": "proposed",
        "lock_date": "2028-03-03",
        "price_lock": "2028-03-03T23:59",
        "locks_at": "2028-03-04T00:00",
        "commit_deadline": "2028-03-05T21:00",
        "reveal_deadline": "2028-03-06T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 9,
        "tag": "09",
        "label": "Ninth Ballot",
        "status": "proposed",
        "lock_date": "2028-03-24",
        "price_lock": "2028-03-24T23:59",
        "locks_at": "2028-03-25T00:00",
        "commit_deadline": "2028-03-26T21:00",
        "reveal_deadline": "2028-03-27T21:00",
        "last_for": [],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      },
      {
        "ballot": 10,
        "tag": "10",
        "label": "Tenth Ballot",
        "status": "proposed",
        "lock_date": "2028-05-19",
        "price_lock": "2028-05-19T23:59",
        "locks_at": "2028-05-20T00:00",
        "commit_deadline": "2028-05-21T21:00",
        "reveal_deadline": "2028-05-22T21:00",
        "last_for": [
          "D",
          "R"
        ],
        "derived": {
          "commit_deadline": false,
          "reveal_deadline": false
        }
      }
    ],
    "last_ballot": {
      "D": 10,
      "R": 10
    },
    "events": [
      {
        "id": "dem_south_carolina",
        "label": "Democratic primary, South Carolina",
        "kind": "contest",
        "party": "D",
        "date": "2028-01-22",
        "date_end": null,
        "status": "confirmed",
        "note": "Early-state order confirmed by DNC vote, 2026-08-15."
      },
      {
        "id": "dem_nevada",
        "label": "Democratic caucuses, Nevada",
        "kind": "contest",
        "party": "D",
        "date": "2028-02-01",
        "date_end": null,
        "status": "confirmed",
        "note": "Early-state order confirmed by DNC vote, 2026-08-15."
      },
      {
        "id": "dem_new_hampshire",
        "label": "Democratic primary, New Hampshire",
        "kind": "contest",
        "party": "D",
        "date": "2028-02-08",
        "date_end": null,
        "status": "confirmed",
        "note": "Early-state order confirmed by DNC vote, 2026-08-15."
      },
      {
        "id": "dem_new_mexico",
        "label": "Democratic primary, New Mexico",
        "kind": "contest",
        "party": "D",
        "date": "2028-02-15",
        "date_end": null,
        "status": "confirmed",
        "note": "Early-state order confirmed by DNC vote, 2026-08-15."
      },
      {
        "id": "dem_michigan",
        "label": "Democratic primary, Michigan",
        "kind": "contest",
        "party": "D",
        "date": "2028-02-22",
        "date_end": null,
        "status": "confirmed",
        "note": "Early-state order confirmed by DNC vote, 2026-08-15."
      },
      {
        "id": "dem_virginia",
        "label": "Democratic primary, Virginia",
        "kind": "contest",
        "party": "D",
        "date": "2028-02-29",
        "date_end": null,
        "status": "confirmed",
        "note": "Early-state order confirmed by DNC vote, 2026-08-15."
      },
      {
        "id": "super_tuesday",
        "label": "Super Tuesday",
        "kind": "contest",
        "party": null,
        "date": "2028-03-07",
        "date_end": null,
        "status": "confirmed",
        "note": "Date confirmed; the participating states are still proposed."
      },
      {
        "id": "dnc_convention",
        "label": "Democratic National Convention",
        "kind": "convention",
        "party": "D",
        "date": "2028-08-07",
        "date_end": "2028-08-10",
        "status": "confirmed",
        "note": "Dates confirmed; host city to be announced."
      },
      {
        "id": "gop_iowa",
        "label": "Republican caucuses, Iowa",
        "kind": "contest",
        "party": "R",
        "date": null,
        "date_end": null,
        "status": "tbd",
        "note": "First in the Republican order (order confirmed); date not yet set, expected January 2028."
      },
      {
        "id": "rnc_convention",
        "label": "Republican National Convention",
        "kind": "convention",
        "party": "R",
        "date": null,
        "date_end": null,
        "status": "tbd",
        "note": "Host city confirmed as Houston; dates to be announced."
      }
    ]
  }
};

export const CONFIG_DIGEST = "30894832e259a97cdfeecc9a87c06010ca6b07f5cdd40dfd057d4b41b1509d17";

export default CONFIG;
