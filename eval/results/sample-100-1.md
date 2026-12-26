Sample of 100 text-only reports from the evaluation split (seed 1).

| Question | Correct | Baseline |
|---|---|---|
| Language detected | 100 % (100/100) | - |
| Layer | 57 % (57/100) | 26 % (26/100) by always answering `backend` |
| Service | 56 % (56/100) | 24 % (24/100) by always answering `storefront-web` |
| Severity, exact level | 69 % (69/100) | 50 % (50/100) by always answering `major` |
| Severity, at most one level off | 94 % (94/100) | - |
| Complete (yes at 0.6) | 44 % (44/100) | 66 % (66/100) by always answering yes |
| Blocked (yes at 0.5) | 59 % (59/100) | - |

| Language | Reports | Layer | Service |
|---|---|---|---|
| es | 60 | 57 % (34/60) | 57 % (34/60) |
| en | 30 | 63 % (19/30) | 50 % (15/30) |
| pt | 5 | 80 % (4/5) | 60 % (3/5) |
| fr | 5 | 0 % (0/5) | 80 % (4/5) |

| True layer | Correct | Most common wrong answers |
|---|---|---|
| architecture | 100 % (9/9) | - |
| backend | 35 % (9/26) | infrastructure (7), database (6) |
| database | 61 % (11/18) | infrastructure (6), backend (1) |
| frontend | 53 % (10/19) | database (6), backend (2) |
| infrastructure | 71 % (10/14) | backend (2), frontend (2) |
| server_outage | 57 % (4/7) | infrastructure (3) |
| unknown | 57 % (4/7) | frontend (2), backend (1) |

| Confidence at least | Reports (layer) | Layer correct | Reports (service) | Service correct |
|---|---|---|---|---|
| 0.5 | 42 % (42/100) | 69 % (29/42) | 54 % (54/100) | 70 % (38/54) |
| 0.7 | 15 % (15/100) | 80 % (12/15) | 35 % (35/100) | 74 % (26/35) |
| 0.85 | 4 % (4/100) | 100 % (4/4) | 16 % (16/100) | 81 % (13/16) |

Reports with a failure flag: 0. Median time per report: 11 s.
