Sample of 100 text-only reports from the evaluation split (seed 1).
Full text pipeline.

| Question | Correct | Baseline |
|---|---|---|
| Language detected | 100 % (100/100) | - |
| Layer | 59 % (59/100) | 26 % (26/100) by always answering `backend` |
| Service | 57 % (57/100) | 24 % (24/100) by always answering `storefront-web` |
| Severity, exact level | 71 % (71/100) | 50 % (50/100) by always answering `major` |
| Severity, at most one level off | 95 % (95/100) | - |
| Complete (yes at 0.6) | 63 % (63/100) | 66 % (66/100) by always answering yes |
| Blocked (yes at 0.5) | 74 % (74/100) | - |

Ranking quality (AUC), whatever the threshold: complete 1.00, blocked 0.99.

| Language | Reports | Layer | Service |
|---|---|---|---|
| es | 60 | 57 % (34/60) | 55 % (33/60) |
| en | 30 | 70 % (21/30) | 57 % (17/30) |
| pt | 5 | 80 % (4/5) | 60 % (3/5) |
| fr | 5 | 0 % (0/5) | 80 % (4/5) |

| True layer | Correct | Most common wrong answers |
|---|---|---|
| architecture | 100 % (9/9) | - |
| backend | 38 % (10/26) | infrastructure (7), database (6) |
| database | 61 % (11/18) | infrastructure (5), backend (2) |
| frontend | 58 % (11/19) | database (3), backend (3) |
| infrastructure | 79 % (11/14) | frontend (2), backend (1) |
| server_outage | 57 % (4/7) | infrastructure (2), backend (1) |
| unknown | 43 % (3/7) | frontend (3), backend (1) |

| Confidence at least | Reports (layer) | Layer correct | Reports (service) | Service correct |
|---|---|---|---|---|
| 0.5 | 40 % (40/100) | 73 % (29/40) | 56 % (56/100) | 73 % (41/56) |
| 0.7 | 19 % (19/100) | 68 % (13/19) | 34 % (34/100) | 71 % (24/34) |
| 0.85 | 6 % (6/100) | 100 % (6/6) | 18 % (18/100) | 83 % (15/18) |

Reports with a failure flag: 0. Median time per report: 12 s.
