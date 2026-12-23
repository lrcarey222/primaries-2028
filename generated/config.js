/* GENERATED FILE — DO NOT EDIT.
   Written by scripts/01_build_config_bundle.mjs from config/*.yml.
   Edit the YAML and re-run `npm run bundle`. Any edit here is overwritten.

   config digest: a06427ad20a1a29330bab102ab0feee01f997fc55f009abe840f71d01fd99ded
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
    "teams": {
      "min": 6,
      "max": 8,
      "expected": 8
    },
    "parties": [
      "D",
      "R"
    ],
    "delegates": {
      "D": {
        "pledged": 3949,
        "status": "proposed",
        "note": "2024 figure; the Chair confirms once the 2028 delegate selection rules are final"
      },
      "R": {
        "pledged": 2429,
        "status": "proposed",
        "note": "bound delegates; 2024 figure; the Chair confirms once the 2028 rules and state allocations are final"
      }
    },
    "roster": {
      "max": 8,
      "min_per_party": 1
    },
    "calendar": {
      "timezone": "America/New_York",
      "lock_weekday": "friday",
      "draft": {
        "pool_lock": "2027-01-01",
        "signup_deadline": "2027-01-01T21:00",
        "held_by": "2027-01-07T21:00",
        "status": "proposed"
      },
      "weeks": {
        "first_lock": "2027-01-08",
        "every_days": 7,
        "claim_time": "21:00",
        "last_lock": "2028-09-29",
        "moves": [],
        "status": "proposed"
      },
      "trade_deadline": "2028-03-03",
      "events": [
        {
          "id": "dem_south_carolina",
          "label": "Democratic primary, South Carolina",
          "kind": "contest",
          "party": "D",
          "date": "2028-01-22",
          "status": "confirmed",
          "early": true,
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_nevada",
          "label": "Democratic caucuses, Nevada",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-01",
          "status": "confirmed",
          "early": true,
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_new_hampshire",
          "label": "Democratic primary, New Hampshire",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-08",
          "status": "confirmed",
          "early": true,
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_new_mexico",
          "label": "Democratic primary, New Mexico",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-15",
          "status": "confirmed",
          "early": true,
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_michigan",
          "label": "Democratic primary, Michigan",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-22",
          "status": "confirmed",
          "early": true,
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "dem_virginia",
          "label": "Democratic primary, Virginia",
          "kind": "contest",
          "party": "D",
          "date": "2028-02-29",
          "status": "confirmed",
          "early": true,
          "note": "Early-state order confirmed by DNC vote, 2026-08-15."
        },
        {
          "id": "gop_iowa",
          "label": "Republican caucuses, Iowa",
          "kind": "contest",
          "party": "R",
          "date": null,
          "status": "tbd",
          "early": true,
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
      "tuned": true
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
      "min_listing_age_days": 14,
      "listing_lookback_days": 90,
      "spread_abs": 0.01,
      "spread_rel": 0.5,
      "min_volume": 10000
    },
    "points": {
      "scale": 10000,
      "precision": 1
    },
    "draft": {
      "budget": 100,
      "min_bid_floor": 1,
      "min_bid_fraction": 0.75,
      "note": "Favourites are usually worth bidding well above their minimum. Cash saved for waivers buys little: after the draft the free-agent pool usually holds only a few percent of each party's chances."
    },
    "waivers": {
      "max_claims": 10,
      "tiebreak_seed": "superdelegates-waivers"
    },
    "trades": {
      "max_per_side": 4
    },
    "h2h": {
      "win_bonus": 260,
      "seed": "superdelegates-schedule"
    },
    "endgame": {
      "settlement_prices": {
        "nominee": 1,
        "others": 0
      },
      "tiebreak_seed": "superdelegates-tiebreak"
    },
    "results": {
      "delegate_payout": 0.5,
      "early_state_bonus": 0.05,
      "plausibility": {
        "max_contest_share": 0.15,
        "max_record_lag_days": 30
      }
    },
    "awards": {},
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
    "rulebook": {
      "max_words": 600
    },
    "calibration": {
      "synthetic_seasons": 2000,
      "seed": "superdelegates-calibration",
      "daily_sigma_logit": 0.04,
      "simulation": {
        "field_size": 40,
        "late_entrants_per_week": 0.035,
        "dropout_per_week": 0.01,
        "initial_spread_logit": 1.6,
        "concentration_end": 8,
        "quote_half_spread": 0.004,
        "bots": [
          "stars",
          "depth",
          "balanced",
          "hedger",
          "idle"
        ],
        "contests": {
          "schedule": {
            "D": [
              {
                "after_lock": 52,
                "days": 15,
                "share": 0.015
              },
              {
                "after_lock": 52,
                "days": 25,
                "share": 0.01
              },
              {
                "after_lock": 56,
                "days": 4,
                "share": 0.006
              },
              {
                "after_lock": 56,
                "days": 11,
                "share": 0.009
              },
              {
                "after_lock": 56,
                "days": 18,
                "share": 0.03
              },
              {
                "after_lock": 56,
                "days": 25,
                "share": 0.025
              },
              {
                "after_lock": 60,
                "days": 4,
                "share": 0.34
              },
              {
                "after_lock": 60,
                "days": 11,
                "share": 0.08
              },
              {
                "after_lock": 60,
                "days": 18,
                "share": 0.06
              },
              {
                "after_lock": 63,
                "days": 25,
                "share": 0.12
              },
              {
                "after_lock": 63,
                "days": 32,
                "share": 0.07
              },
              {
                "after_lock": 63,
                "days": 46,
                "share": 0.05
              },
              {
                "after_lock": 71,
                "days": 18,
                "share": 0.12
              }
            ],
            "R": [
              {
                "after_lock": 52,
                "days": 8,
                "share": 0.016
              },
              {
                "after_lock": 52,
                "days": 16,
                "share": 0.009
              },
              {
                "after_lock": 56,
                "days": 20,
                "share": 0.02
              },
              {
                "after_lock": 56,
                "days": 27,
                "share": 0.03
              },
              {
                "after_lock": 60,
                "days": 4,
                "share": 0.36
              },
              {
                "after_lock": 60,
                "days": 11,
                "share": 0.15
              },
              {
                "after_lock": 60,
                "days": 18,
                "share": 0.08
              },
              {
                "after_lock": 63,
                "days": 25,
                "share": 0.1
              },
              {
                "after_lock": 63,
                "days": 46,
                "share": 0.08
              },
              {
                "after_lock": 71,
                "days": 18,
                "share": 0.1
              }
            ]
          },
          "vote_power": 0.6,
          "vote_noise_logit": 0.3,
          "viability": {
            "D": 0.15,
            "R": 0.2
          },
          "winner_take_all": {
            "R": 0.5
          },
          "recorded_after_days": 1,
          "recorded_time": "10:00",
          "revision_chance": 0.25,
          "revision_after_days": 14,
          "revision_shift": 0.02
        }
      },
      "targets": {
        "h2h_share_of_spread": {
          "min": 0.15,
          "max": 0.25
        },
        "dividend_share_of_spread": {
          "min": 0.08,
          "max": 0.35
        },
        "early_bonus_share_of_spread": {
          "min": 0.02,
          "max": 0.15
        },
        "idle_team_win_share": {
          "max_ratio_to_fair": 1
        },
        "nomination_seat_fairness": {
          "max": 0.04
        },
        "strategy_worst_gap": {
          "report_only": true
        },
        "last_at_midseason_wins": {
          "min": 0.02
        },
        "leader_at_midseason_wins": {
          "max": 0.5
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
    },
    "chair_team": null
  },
  "season": {
    "timezone": "America/New_York",
    "draft": {
      "pool_lock_date": "2027-01-01",
      "pool_lock": "2027-01-01T23:59",
      "pool_locks_at": "2027-01-02T00:00",
      "signup_deadline": "2027-01-01T21:00",
      "held_by": "2027-01-07T21:00",
      "status": "proposed"
    },
    "weeks": [
      {
        "k": 0,
        "tag": "week-00",
        "lock_date": "2027-01-08",
        "price_lock": "2027-01-08T23:59",
        "locks_at": "2027-01-09T00:00",
        "claim_deadline": null,
        "opens_at": null,
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 1,
        "tag": "week-01",
        "lock_date": "2027-01-15",
        "price_lock": "2027-01-15T23:59",
        "locks_at": "2027-01-16T00:00",
        "claim_deadline": "2027-01-15T21:00",
        "opens_at": "2027-01-09T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 2,
        "tag": "week-02",
        "lock_date": "2027-01-22",
        "price_lock": "2027-01-22T23:59",
        "locks_at": "2027-01-23T00:00",
        "claim_deadline": "2027-01-22T21:00",
        "opens_at": "2027-01-16T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 3,
        "tag": "week-03",
        "lock_date": "2027-01-29",
        "price_lock": "2027-01-29T23:59",
        "locks_at": "2027-01-30T00:00",
        "claim_deadline": "2027-01-29T21:00",
        "opens_at": "2027-01-23T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 4,
        "tag": "week-04",
        "lock_date": "2027-02-05",
        "price_lock": "2027-02-05T23:59",
        "locks_at": "2027-02-06T00:00",
        "claim_deadline": "2027-02-05T21:00",
        "opens_at": "2027-01-30T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 5,
        "tag": "week-05",
        "lock_date": "2027-02-12",
        "price_lock": "2027-02-12T23:59",
        "locks_at": "2027-02-13T00:00",
        "claim_deadline": "2027-02-12T21:00",
        "opens_at": "2027-02-06T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 6,
        "tag": "week-06",
        "lock_date": "2027-02-19",
        "price_lock": "2027-02-19T23:59",
        "locks_at": "2027-02-20T00:00",
        "claim_deadline": "2027-02-19T21:00",
        "opens_at": "2027-02-13T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 7,
        "tag": "week-07",
        "lock_date": "2027-02-26",
        "price_lock": "2027-02-26T23:59",
        "locks_at": "2027-02-27T00:00",
        "claim_deadline": "2027-02-26T21:00",
        "opens_at": "2027-02-20T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 8,
        "tag": "week-08",
        "lock_date": "2027-03-05",
        "price_lock": "2027-03-05T23:59",
        "locks_at": "2027-03-06T00:00",
        "claim_deadline": "2027-03-05T21:00",
        "opens_at": "2027-02-27T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 9,
        "tag": "week-09",
        "lock_date": "2027-03-12",
        "price_lock": "2027-03-12T23:59",
        "locks_at": "2027-03-13T00:00",
        "claim_deadline": "2027-03-12T21:00",
        "opens_at": "2027-03-06T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 10,
        "tag": "week-10",
        "lock_date": "2027-03-19",
        "price_lock": "2027-03-19T23:59",
        "locks_at": "2027-03-20T00:00",
        "claim_deadline": "2027-03-19T21:00",
        "opens_at": "2027-03-13T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 11,
        "tag": "week-11",
        "lock_date": "2027-03-26",
        "price_lock": "2027-03-26T23:59",
        "locks_at": "2027-03-27T00:00",
        "claim_deadline": "2027-03-26T21:00",
        "opens_at": "2027-03-20T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 12,
        "tag": "week-12",
        "lock_date": "2027-04-02",
        "price_lock": "2027-04-02T23:59",
        "locks_at": "2027-04-03T00:00",
        "claim_deadline": "2027-04-02T21:00",
        "opens_at": "2027-03-27T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 13,
        "tag": "week-13",
        "lock_date": "2027-04-09",
        "price_lock": "2027-04-09T23:59",
        "locks_at": "2027-04-10T00:00",
        "claim_deadline": "2027-04-09T21:00",
        "opens_at": "2027-04-03T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 14,
        "tag": "week-14",
        "lock_date": "2027-04-16",
        "price_lock": "2027-04-16T23:59",
        "locks_at": "2027-04-17T00:00",
        "claim_deadline": "2027-04-16T21:00",
        "opens_at": "2027-04-10T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 15,
        "tag": "week-15",
        "lock_date": "2027-04-23",
        "price_lock": "2027-04-23T23:59",
        "locks_at": "2027-04-24T00:00",
        "claim_deadline": "2027-04-23T21:00",
        "opens_at": "2027-04-17T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 16,
        "tag": "week-16",
        "lock_date": "2027-04-30",
        "price_lock": "2027-04-30T23:59",
        "locks_at": "2027-05-01T00:00",
        "claim_deadline": "2027-04-30T21:00",
        "opens_at": "2027-04-24T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 17,
        "tag": "week-17",
        "lock_date": "2027-05-07",
        "price_lock": "2027-05-07T23:59",
        "locks_at": "2027-05-08T00:00",
        "claim_deadline": "2027-05-07T21:00",
        "opens_at": "2027-05-01T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 18,
        "tag": "week-18",
        "lock_date": "2027-05-14",
        "price_lock": "2027-05-14T23:59",
        "locks_at": "2027-05-15T00:00",
        "claim_deadline": "2027-05-14T21:00",
        "opens_at": "2027-05-08T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 19,
        "tag": "week-19",
        "lock_date": "2027-05-21",
        "price_lock": "2027-05-21T23:59",
        "locks_at": "2027-05-22T00:00",
        "claim_deadline": "2027-05-21T21:00",
        "opens_at": "2027-05-15T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 20,
        "tag": "week-20",
        "lock_date": "2027-05-28",
        "price_lock": "2027-05-28T23:59",
        "locks_at": "2027-05-29T00:00",
        "claim_deadline": "2027-05-28T21:00",
        "opens_at": "2027-05-22T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 21,
        "tag": "week-21",
        "lock_date": "2027-06-04",
        "price_lock": "2027-06-04T23:59",
        "locks_at": "2027-06-05T00:00",
        "claim_deadline": "2027-06-04T21:00",
        "opens_at": "2027-05-29T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 22,
        "tag": "week-22",
        "lock_date": "2027-06-11",
        "price_lock": "2027-06-11T23:59",
        "locks_at": "2027-06-12T00:00",
        "claim_deadline": "2027-06-11T21:00",
        "opens_at": "2027-06-05T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 23,
        "tag": "week-23",
        "lock_date": "2027-06-18",
        "price_lock": "2027-06-18T23:59",
        "locks_at": "2027-06-19T00:00",
        "claim_deadline": "2027-06-18T21:00",
        "opens_at": "2027-06-12T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 24,
        "tag": "week-24",
        "lock_date": "2027-06-25",
        "price_lock": "2027-06-25T23:59",
        "locks_at": "2027-06-26T00:00",
        "claim_deadline": "2027-06-25T21:00",
        "opens_at": "2027-06-19T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 25,
        "tag": "week-25",
        "lock_date": "2027-07-02",
        "price_lock": "2027-07-02T23:59",
        "locks_at": "2027-07-03T00:00",
        "claim_deadline": "2027-07-02T21:00",
        "opens_at": "2027-06-26T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 26,
        "tag": "week-26",
        "lock_date": "2027-07-09",
        "price_lock": "2027-07-09T23:59",
        "locks_at": "2027-07-10T00:00",
        "claim_deadline": "2027-07-09T21:00",
        "opens_at": "2027-07-03T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 27,
        "tag": "week-27",
        "lock_date": "2027-07-16",
        "price_lock": "2027-07-16T23:59",
        "locks_at": "2027-07-17T00:00",
        "claim_deadline": "2027-07-16T21:00",
        "opens_at": "2027-07-10T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 28,
        "tag": "week-28",
        "lock_date": "2027-07-23",
        "price_lock": "2027-07-23T23:59",
        "locks_at": "2027-07-24T00:00",
        "claim_deadline": "2027-07-23T21:00",
        "opens_at": "2027-07-17T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 29,
        "tag": "week-29",
        "lock_date": "2027-07-30",
        "price_lock": "2027-07-30T23:59",
        "locks_at": "2027-07-31T00:00",
        "claim_deadline": "2027-07-30T21:00",
        "opens_at": "2027-07-24T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 30,
        "tag": "week-30",
        "lock_date": "2027-08-06",
        "price_lock": "2027-08-06T23:59",
        "locks_at": "2027-08-07T00:00",
        "claim_deadline": "2027-08-06T21:00",
        "opens_at": "2027-07-31T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 31,
        "tag": "week-31",
        "lock_date": "2027-08-13",
        "price_lock": "2027-08-13T23:59",
        "locks_at": "2027-08-14T00:00",
        "claim_deadline": "2027-08-13T21:00",
        "opens_at": "2027-08-07T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 32,
        "tag": "week-32",
        "lock_date": "2027-08-20",
        "price_lock": "2027-08-20T23:59",
        "locks_at": "2027-08-21T00:00",
        "claim_deadline": "2027-08-20T21:00",
        "opens_at": "2027-08-14T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 33,
        "tag": "week-33",
        "lock_date": "2027-08-27",
        "price_lock": "2027-08-27T23:59",
        "locks_at": "2027-08-28T00:00",
        "claim_deadline": "2027-08-27T21:00",
        "opens_at": "2027-08-21T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 34,
        "tag": "week-34",
        "lock_date": "2027-09-03",
        "price_lock": "2027-09-03T23:59",
        "locks_at": "2027-09-04T00:00",
        "claim_deadline": "2027-09-03T21:00",
        "opens_at": "2027-08-28T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 35,
        "tag": "week-35",
        "lock_date": "2027-09-10",
        "price_lock": "2027-09-10T23:59",
        "locks_at": "2027-09-11T00:00",
        "claim_deadline": "2027-09-10T21:00",
        "opens_at": "2027-09-04T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 36,
        "tag": "week-36",
        "lock_date": "2027-09-17",
        "price_lock": "2027-09-17T23:59",
        "locks_at": "2027-09-18T00:00",
        "claim_deadline": "2027-09-17T21:00",
        "opens_at": "2027-09-11T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 37,
        "tag": "week-37",
        "lock_date": "2027-09-24",
        "price_lock": "2027-09-24T23:59",
        "locks_at": "2027-09-25T00:00",
        "claim_deadline": "2027-09-24T21:00",
        "opens_at": "2027-09-18T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 38,
        "tag": "week-38",
        "lock_date": "2027-10-01",
        "price_lock": "2027-10-01T23:59",
        "locks_at": "2027-10-02T00:00",
        "claim_deadline": "2027-10-01T21:00",
        "opens_at": "2027-09-25T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 39,
        "tag": "week-39",
        "lock_date": "2027-10-08",
        "price_lock": "2027-10-08T23:59",
        "locks_at": "2027-10-09T00:00",
        "claim_deadline": "2027-10-08T21:00",
        "opens_at": "2027-10-02T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 40,
        "tag": "week-40",
        "lock_date": "2027-10-15",
        "price_lock": "2027-10-15T23:59",
        "locks_at": "2027-10-16T00:00",
        "claim_deadline": "2027-10-15T21:00",
        "opens_at": "2027-10-09T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 41,
        "tag": "week-41",
        "lock_date": "2027-10-22",
        "price_lock": "2027-10-22T23:59",
        "locks_at": "2027-10-23T00:00",
        "claim_deadline": "2027-10-22T21:00",
        "opens_at": "2027-10-16T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 42,
        "tag": "week-42",
        "lock_date": "2027-10-29",
        "price_lock": "2027-10-29T23:59",
        "locks_at": "2027-10-30T00:00",
        "claim_deadline": "2027-10-29T21:00",
        "opens_at": "2027-10-23T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 43,
        "tag": "week-43",
        "lock_date": "2027-11-05",
        "price_lock": "2027-11-05T23:59",
        "locks_at": "2027-11-06T00:00",
        "claim_deadline": "2027-11-05T21:00",
        "opens_at": "2027-10-30T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 44,
        "tag": "week-44",
        "lock_date": "2027-11-12",
        "price_lock": "2027-11-12T23:59",
        "locks_at": "2027-11-13T00:00",
        "claim_deadline": "2027-11-12T21:00",
        "opens_at": "2027-11-06T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 45,
        "tag": "week-45",
        "lock_date": "2027-11-19",
        "price_lock": "2027-11-19T23:59",
        "locks_at": "2027-11-20T00:00",
        "claim_deadline": "2027-11-19T21:00",
        "opens_at": "2027-11-13T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 46,
        "tag": "week-46",
        "lock_date": "2027-11-26",
        "price_lock": "2027-11-26T23:59",
        "locks_at": "2027-11-27T00:00",
        "claim_deadline": "2027-11-26T21:00",
        "opens_at": "2027-11-20T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 47,
        "tag": "week-47",
        "lock_date": "2027-12-03",
        "price_lock": "2027-12-03T23:59",
        "locks_at": "2027-12-04T00:00",
        "claim_deadline": "2027-12-03T21:00",
        "opens_at": "2027-11-27T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 48,
        "tag": "week-48",
        "lock_date": "2027-12-10",
        "price_lock": "2027-12-10T23:59",
        "locks_at": "2027-12-11T00:00",
        "claim_deadline": "2027-12-10T21:00",
        "opens_at": "2027-12-04T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 49,
        "tag": "week-49",
        "lock_date": "2027-12-17",
        "price_lock": "2027-12-17T23:59",
        "locks_at": "2027-12-18T00:00",
        "claim_deadline": "2027-12-17T21:00",
        "opens_at": "2027-12-11T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 50,
        "tag": "week-50",
        "lock_date": "2027-12-24",
        "price_lock": "2027-12-24T23:59",
        "locks_at": "2027-12-25T00:00",
        "claim_deadline": "2027-12-24T21:00",
        "opens_at": "2027-12-18T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 51,
        "tag": "week-51",
        "lock_date": "2027-12-31",
        "price_lock": "2027-12-31T23:59",
        "locks_at": "2028-01-01T00:00",
        "claim_deadline": "2027-12-31T21:00",
        "opens_at": "2027-12-25T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 52,
        "tag": "week-52",
        "lock_date": "2028-01-07",
        "price_lock": "2028-01-07T23:59",
        "locks_at": "2028-01-08T00:00",
        "claim_deadline": "2028-01-07T21:00",
        "opens_at": "2028-01-01T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 53,
        "tag": "week-53",
        "lock_date": "2028-01-14",
        "price_lock": "2028-01-14T23:59",
        "locks_at": "2028-01-15T00:00",
        "claim_deadline": "2028-01-14T21:00",
        "opens_at": "2028-01-08T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 54,
        "tag": "week-54",
        "lock_date": "2028-01-21",
        "price_lock": "2028-01-21T23:59",
        "locks_at": "2028-01-22T00:00",
        "claim_deadline": "2028-01-21T21:00",
        "opens_at": "2028-01-15T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 55,
        "tag": "week-55",
        "lock_date": "2028-01-28",
        "price_lock": "2028-01-28T23:59",
        "locks_at": "2028-01-29T00:00",
        "claim_deadline": "2028-01-28T21:00",
        "opens_at": "2028-01-22T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 56,
        "tag": "week-56",
        "lock_date": "2028-02-04",
        "price_lock": "2028-02-04T23:59",
        "locks_at": "2028-02-05T00:00",
        "claim_deadline": "2028-02-04T21:00",
        "opens_at": "2028-01-29T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 57,
        "tag": "week-57",
        "lock_date": "2028-02-11",
        "price_lock": "2028-02-11T23:59",
        "locks_at": "2028-02-12T00:00",
        "claim_deadline": "2028-02-11T21:00",
        "opens_at": "2028-02-05T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 58,
        "tag": "week-58",
        "lock_date": "2028-02-18",
        "price_lock": "2028-02-18T23:59",
        "locks_at": "2028-02-19T00:00",
        "claim_deadline": "2028-02-18T21:00",
        "opens_at": "2028-02-12T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 59,
        "tag": "week-59",
        "lock_date": "2028-02-25",
        "price_lock": "2028-02-25T23:59",
        "locks_at": "2028-02-26T00:00",
        "claim_deadline": "2028-02-25T21:00",
        "opens_at": "2028-02-19T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 60,
        "tag": "week-60",
        "lock_date": "2028-03-03",
        "price_lock": "2028-03-03T23:59",
        "locks_at": "2028-03-04T00:00",
        "claim_deadline": "2028-03-03T21:00",
        "opens_at": "2028-02-26T00:00",
        "trades_open": true,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 61,
        "tag": "week-61",
        "lock_date": "2028-03-10",
        "price_lock": "2028-03-10T23:59",
        "locks_at": "2028-03-11T00:00",
        "claim_deadline": "2028-03-10T21:00",
        "opens_at": "2028-03-04T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 62,
        "tag": "week-62",
        "lock_date": "2028-03-17",
        "price_lock": "2028-03-17T23:59",
        "locks_at": "2028-03-18T00:00",
        "claim_deadline": "2028-03-17T21:00",
        "opens_at": "2028-03-11T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 63,
        "tag": "week-63",
        "lock_date": "2028-03-24",
        "price_lock": "2028-03-24T23:59",
        "locks_at": "2028-03-25T00:00",
        "claim_deadline": "2028-03-24T21:00",
        "opens_at": "2028-03-18T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 64,
        "tag": "week-64",
        "lock_date": "2028-03-31",
        "price_lock": "2028-03-31T23:59",
        "locks_at": "2028-04-01T00:00",
        "claim_deadline": "2028-03-31T21:00",
        "opens_at": "2028-03-25T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 65,
        "tag": "week-65",
        "lock_date": "2028-04-07",
        "price_lock": "2028-04-07T23:59",
        "locks_at": "2028-04-08T00:00",
        "claim_deadline": "2028-04-07T21:00",
        "opens_at": "2028-04-01T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 66,
        "tag": "week-66",
        "lock_date": "2028-04-14",
        "price_lock": "2028-04-14T23:59",
        "locks_at": "2028-04-15T00:00",
        "claim_deadline": "2028-04-14T21:00",
        "opens_at": "2028-04-08T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 67,
        "tag": "week-67",
        "lock_date": "2028-04-21",
        "price_lock": "2028-04-21T23:59",
        "locks_at": "2028-04-22T00:00",
        "claim_deadline": "2028-04-21T21:00",
        "opens_at": "2028-04-15T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 68,
        "tag": "week-68",
        "lock_date": "2028-04-28",
        "price_lock": "2028-04-28T23:59",
        "locks_at": "2028-04-29T00:00",
        "claim_deadline": "2028-04-28T21:00",
        "opens_at": "2028-04-22T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 69,
        "tag": "week-69",
        "lock_date": "2028-05-05",
        "price_lock": "2028-05-05T23:59",
        "locks_at": "2028-05-06T00:00",
        "claim_deadline": "2028-05-05T21:00",
        "opens_at": "2028-04-29T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 70,
        "tag": "week-70",
        "lock_date": "2028-05-12",
        "price_lock": "2028-05-12T23:59",
        "locks_at": "2028-05-13T00:00",
        "claim_deadline": "2028-05-12T21:00",
        "opens_at": "2028-05-06T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 71,
        "tag": "week-71",
        "lock_date": "2028-05-19",
        "price_lock": "2028-05-19T23:59",
        "locks_at": "2028-05-20T00:00",
        "claim_deadline": "2028-05-19T21:00",
        "opens_at": "2028-05-13T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 72,
        "tag": "week-72",
        "lock_date": "2028-05-26",
        "price_lock": "2028-05-26T23:59",
        "locks_at": "2028-05-27T00:00",
        "claim_deadline": "2028-05-26T21:00",
        "opens_at": "2028-05-20T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 73,
        "tag": "week-73",
        "lock_date": "2028-06-02",
        "price_lock": "2028-06-02T23:59",
        "locks_at": "2028-06-03T00:00",
        "claim_deadline": "2028-06-02T21:00",
        "opens_at": "2028-05-27T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 74,
        "tag": "week-74",
        "lock_date": "2028-06-09",
        "price_lock": "2028-06-09T23:59",
        "locks_at": "2028-06-10T00:00",
        "claim_deadline": "2028-06-09T21:00",
        "opens_at": "2028-06-03T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 75,
        "tag": "week-75",
        "lock_date": "2028-06-16",
        "price_lock": "2028-06-16T23:59",
        "locks_at": "2028-06-17T00:00",
        "claim_deadline": "2028-06-16T21:00",
        "opens_at": "2028-06-10T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 76,
        "tag": "week-76",
        "lock_date": "2028-06-23",
        "price_lock": "2028-06-23T23:59",
        "locks_at": "2028-06-24T00:00",
        "claim_deadline": "2028-06-23T21:00",
        "opens_at": "2028-06-17T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 77,
        "tag": "week-77",
        "lock_date": "2028-06-30",
        "price_lock": "2028-06-30T23:59",
        "locks_at": "2028-07-01T00:00",
        "claim_deadline": "2028-06-30T21:00",
        "opens_at": "2028-06-24T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 78,
        "tag": "week-78",
        "lock_date": "2028-07-07",
        "price_lock": "2028-07-07T23:59",
        "locks_at": "2028-07-08T00:00",
        "claim_deadline": "2028-07-07T21:00",
        "opens_at": "2028-07-01T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 79,
        "tag": "week-79",
        "lock_date": "2028-07-14",
        "price_lock": "2028-07-14T23:59",
        "locks_at": "2028-07-15T00:00",
        "claim_deadline": "2028-07-14T21:00",
        "opens_at": "2028-07-08T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 80,
        "tag": "week-80",
        "lock_date": "2028-07-21",
        "price_lock": "2028-07-21T23:59",
        "locks_at": "2028-07-22T00:00",
        "claim_deadline": "2028-07-21T21:00",
        "opens_at": "2028-07-15T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 81,
        "tag": "week-81",
        "lock_date": "2028-07-28",
        "price_lock": "2028-07-28T23:59",
        "locks_at": "2028-07-29T00:00",
        "claim_deadline": "2028-07-28T21:00",
        "opens_at": "2028-07-22T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 82,
        "tag": "week-82",
        "lock_date": "2028-08-04",
        "price_lock": "2028-08-04T23:59",
        "locks_at": "2028-08-05T00:00",
        "claim_deadline": "2028-08-04T21:00",
        "opens_at": "2028-07-29T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 83,
        "tag": "week-83",
        "lock_date": "2028-08-11",
        "price_lock": "2028-08-11T23:59",
        "locks_at": "2028-08-12T00:00",
        "claim_deadline": "2028-08-11T21:00",
        "opens_at": "2028-08-05T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 84,
        "tag": "week-84",
        "lock_date": "2028-08-18",
        "price_lock": "2028-08-18T23:59",
        "locks_at": "2028-08-19T00:00",
        "claim_deadline": "2028-08-18T21:00",
        "opens_at": "2028-08-12T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 85,
        "tag": "week-85",
        "lock_date": "2028-08-25",
        "price_lock": "2028-08-25T23:59",
        "locks_at": "2028-08-26T00:00",
        "claim_deadline": "2028-08-25T21:00",
        "opens_at": "2028-08-19T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 86,
        "tag": "week-86",
        "lock_date": "2028-09-01",
        "price_lock": "2028-09-01T23:59",
        "locks_at": "2028-09-02T00:00",
        "claim_deadline": "2028-09-01T21:00",
        "opens_at": "2028-08-26T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 87,
        "tag": "week-87",
        "lock_date": "2028-09-08",
        "price_lock": "2028-09-08T23:59",
        "locks_at": "2028-09-09T00:00",
        "claim_deadline": "2028-09-08T21:00",
        "opens_at": "2028-09-02T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 88,
        "tag": "week-88",
        "lock_date": "2028-09-15",
        "price_lock": "2028-09-15T23:59",
        "locks_at": "2028-09-16T00:00",
        "claim_deadline": "2028-09-15T21:00",
        "opens_at": "2028-09-09T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 89,
        "tag": "week-89",
        "lock_date": "2028-09-22",
        "price_lock": "2028-09-22T23:59",
        "locks_at": "2028-09-23T00:00",
        "claim_deadline": "2028-09-22T21:00",
        "opens_at": "2028-09-16T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      },
      {
        "k": 90,
        "tag": "week-90",
        "lock_date": "2028-09-29",
        "price_lock": "2028-09-29T23:59",
        "locks_at": "2028-09-30T00:00",
        "claim_deadline": "2028-09-29T21:00",
        "opens_at": "2028-09-23T00:00",
        "trades_open": false,
        "status": "proposed",
        "moved": false
      }
    ],
    "trade_deadline_lock": 60,
    "events": [
      {
        "id": "dem_south_carolina",
        "label": "Democratic primary, South Carolina",
        "kind": "contest",
        "party": "D",
        "date": "2028-01-22",
        "date_end": null,
        "status": "confirmed",
        "early": true,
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
        "early": true,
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
        "early": true,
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
        "early": true,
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
        "early": true,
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
        "early": true,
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
        "early": false,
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
        "early": false,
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
        "early": true,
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
        "early": false,
        "note": "Host city confirmed as Houston; dates to be announced."
      }
    ]
  }
};

export const CONFIG_DIGEST = "a06427ad20a1a29330bab102ab0feee01f997fc55f009abe840f71d01fd99ded";

export default CONFIG;
