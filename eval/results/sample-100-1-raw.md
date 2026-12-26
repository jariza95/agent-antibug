Sample of 100 text-only reports from the evaluation split (seed 1).
The Decider received the original text, without translation or extraction.

| Question | Correct | Baseline |
|---|---|---|
| Language detected | 0 % (0/100) | - |
| Layer | 57 % (57/100) | 26 % (26/100) by always answering `backend` |
| Service | 53 % (53/100) | 24 % (24/100) by always answering `storefront-web` |
| Severity, exact level | 66 % (66/100) | 50 % (50/100) by always answering `major` |
| Severity, at most one level off | 95 % (95/100) | - |
| Complete (yes at 0.6) | 41 % (41/100) | 66 % (66/100) by always answering yes |
| Blocked (yes at 0.5) | 79 % (79/100) | - |

Ranking quality (AUC), whatever the threshold: complete 1.00, blocked 0.99.

| Language | Reports | Layer | Service |
|---|---|---|---|
| es | 60 | 60 % (36/60) | 52 % (31/60) |
| en | 30 | 57 % (17/30) | 50 % (15/30) |
| pt | 5 | 80 % (4/5) | 80 % (4/5) |
| fr | 5 | 0 % (0/5) | 60 % (3/5) |

| True layer | Correct | Most common wrong answers |
|---|---|---|
| architecture | 100 % (9/9) | - |
| backend | 27 % (7/26) | database (8), infrastructure (7) |
| database | 61 % (11/18) | infrastructure (6), backend (1) |
| frontend | 47 % (9/19) | database (5), architecture (3) |
| infrastructure | 79 % (11/14) | frontend (2), architecture (1) |
| server_outage | 86 % (6/7) | infrastructure (1) |
| unknown | 57 % (4/7) | frontend (2), backend (1) |

| Confidence at least | Reports (layer) | Layer correct | Reports (service) | Service correct |
|---|---|---|---|---|
| 0.5 | 41 % (41/100) | 68 % (28/41) | 50 % (50/100) | 74 % (37/50) |
| 0.7 | 21 % (21/100) | 76 % (16/21) | 36 % (36/100) | 75 % (27/36) |
| 0.85 | 8 % (8/100) | 75 % (6/8) | 15 % (15/100) | 73 % (11/15) |

Reports with a failure flag: 0. Median time per report: 9 s.
