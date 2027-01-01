# Technical spike results (Task 1.6)

Script: [`scripts/spike.ts`](../scripts/spike.ts). References: `design.md` §6 (Decider format) and §13 (risks and plan B).

**Overall status: verified against the real Decider and a real LLM.** The Strands SDK checks (a, b, c) ran through LiteLLM with `gemini/gemini-3.5-flash-lite`, and the Decider checks (d, e) ran on CPU with the real E2B model. No figure on this page is estimated unless it says so.

## 1. Environment where it ran

| Item | Value |
|---|---|
| System | Windows, ARM64 (Snapdragon X Plus X1P42100, 8 cores), 15.6 GiB of RAM |
| Node / pnpm | v24.14.0 / 10.34.10 (via `corepack pnpm`) |
| `@strands-agents/sdk` | 1.29.0 |
| `openai` / `zod` | 6.45.0 / 4.6.7 |
| Docker | 29.2.1, Linux VM with 7.5 GiB and 8 CPUs, no GPU |
| Decider | `strands-decider` 0.5.0, PyTorch 2.16.0+cpu, `strands-decider-E2B-gemma4-v2-2611`, `--device cpu --dtype bfloat16` |
| LLM | LiteLLM (`main-stable`) with `gemini/gemini-3.5-flash-lite` and `gemini/gemini-embedding-2` |

## 2. Summary by step

| Step | What was tested | Result | With what |
|---|---|---|---|
| (a) | `OpenAIModel` with `baseURL` | **Verified** | Stub, then LiteLLM |
| (b) | Structured output with Zod | **Verified** | Stub, then LiteLLM |
| (c) | 2-node `Graph`, one node deterministic, with `invocationState` | **Verified** (deterministic nodes, no network) and **verified with stub** (deterministic to `Agent`) | No network / stub |
| (d) | Decider HTTP format (`choice`, `noul`, `score`, with and without `images`) | **Verified** | Real Decider |
| (e) | Time with 1 and 6 questions, and RAM, on CPU with E2B | **Measured** | Real Decider |

"Stub" is an HTTP server that `scripts/spike.ts --stub` starts on `127.0.0.1` and that replies with fixed data to the Chat Completions protocol. It is useful to check the behaviour of the SDK, not that of LiteLLM or of any model.

### What was verified (SDK 1.29.0)

Output of `corepack pnpm tsx scripts/spike.ts --stub --steps a,b,c`: all three steps `PASS`.

**(a) `OpenAIModel` with `baseURL`.**
- With `new OpenAIModel({ api: 'chat', modelId, apiKey, clientConfig: { baseURL } })` the request arrives as `POST /v1/chat/completions`, with `Authorization: Bearer <key>` and the configured `model`.
- `baseURL` goes inside `clientConfig`, not as a top-level option (confirmed in `OpenAIModelOptions`).
- `api: 'chat'` must be passed. The SDK default is the Responses API, which LiteLLM may not expose the same way for every provider.
- **Verified with LiteLLM:** a text reply came back through the `antibug-chat` alias.

**(b) Structured output with Zod.**
- `new Agent({ structuredOutputSchema: ExtractionSchema })` sends the schema as a tool (`strands_structured_output`) with its JSON Schema (correct `required` fields). `result.structuredOutput` returns the validated object, which the script validates again with `ExtractionSchema.safeParse`.
- `result.structuredOutput` is typed generically, so it is worth passing it through the Zod schema again to get the inferred type.
- **Important finding for Task 6.3:** if the model returns off-schema data and no limits are set, the SDK **retries forever**. The stub received between 195 and 226 calls in 1.5 s until cancellation. With `limits: { structuredOutputAttempts: N, turns: M }` in `invoke()`, the call ends with `stopReason: 'limitStructuredOutputAttempts'` and `structuredOutput === undefined`, without throwing. That is how the `extraction_failed` flag is implemented. This does not contradict the design, but Task 6.3 must set those limits (the SDK documentation for `InvokeLimits` says so explicitly).
- **Verified with LiteLLM:** the model called the structured output tool, and fields that the report does not mention came back as `null`.

**(c) `Graph` with a deterministic node and `invocationState`.**
- The SDK has no "function" node. A deterministic node is written as a subclass of `Node` (exported from `@strands-agents/sdk/multiagent`, not from the root) with `async *handle(input, state, options)`. It returns `{ content: [new TextBlock(...)] }`.
- `options.invocationState` is the same object that was passed to `graph.invoke(input, { invocationState })`: what one node writes is visible to the next one and also to the caller when it finishes (checked with `trail` and `serviceHints`).
- An `Agent` can be the second node (`new Graph({ nodes: [normalize, agent], edges: [['normalize', 'extract']] })`; the `Agent`'s `id` is the node id). It receives the previous node's output as a text block `[node: normalize]` followed by its content, and `NodeResult.structuredOutput` carries the `Agent`'s validated output.
- The SDK warns if the `Graph` does not define `maxSteps` or `timeout`. The script sets both. Task 6.4 must do the same.
- **Not verified:** behaviour when real nodes fail (Presidio, LiteLLM) or conditional branches, which were not used.

### Other SDK findings that affect the design

1. **`openai` is an optional (peer) dependency of the SDK.** Without installing it, `import '@strands-agents/sdk/models/openai'` fails with `ERR_MODULE_NOT_FOUND`. `zod` is also a peer. `@strands-agents/sdk`, `openai` and `zod` were added as root `devDependencies`. In Task 6, `openai` must be declared as a dependency of the package that creates the model.
2. **The SDK ships `HttpDecisionModel`** (`@strands-agents/sdk/decisions/http`), which speaks the System One format against `/v1/systemone`. Its code confirms the request skeleton (`{ state, model?, questions }`, with `type: 'choice' | 'noul'`, `instructions` and `criteria`). **It does not work for Antibug as it is**: it only supports `choice` questions (without per-option descriptions, it sends them as `null`) and `noul`, rejects binary content (there are no `images`) and has no `score`. The custom `HttpDeciderEngine` of Task 5.2 is still needed, as the design says.

## 3. Decider on CPU: (d) and (e)

### HTTP format

The format in `design.md` §6.1 and §6.2 is correct, with these details:

- `score` takes `criteria` as an ordered list. The answer has `score` (expected level, starting at 0), `probabilities` keyed by level index (`"0"`, `"1"`, …), `legend` (index to label) and `confidence`.
- `images` is a list of plain base64 strings.
- `noul` has no `confidence`.

### Getting it to run on this machine

The stock command (`strands-decider serve … --device cpu`) does not work here:

1. **Memory.** The default dtype on CPU is `float32`, about twice the 10 GB of `bfloat16` weights. `--dtype bfloat16` is required.
2. **Speed.** In `bfloat16`, PyTorch's scaled dot product attention took 1,085 ms for a 200-token input, against 8.8 ms in `float32`. Computing only that operation in `float32` ([`deploy/decider/serve_cpu.py`](../deploy/decider/serve_cpu.py)) took one short question from 16.3 s to 2.7–5.1 s. The answer changed from 0.388 to 0.381.
3. **Warm-up.** The default warm-up, which includes an image, had not finished after more than 10 minutes without the fix. The service starts with `--no-warmup`.

The fix was measured on this one CPU. On x86 it may be unnecessary.

### Measurements

With the fix applied. Times are measured by the client, `n` = 2 per size, so treat them as an order of magnitude.

| Measure | Value |
|---|---|
| First download | 9.6 GB, about 4 minutes on this connection |
| Model load, weights already downloaded | about 20 s |
| First request (6 questions) | 29.1 s |
| 1 question, median | 8.6 s (7.7–9.4) |
| 6 questions, median | 16.3 s (13.0–19.6) |
| 6 questions + image, median | 23.6 s (12.3–34.9) |
| `agent-antibug classify` with the demo-shop profile (8 services) | 23.4 s; 39.2 s with a screenshot |
| Memory reported by `docker stats` | about 0.8 GiB |
| Resident memory of the process, including memory-mapped weights | about 4.8 GB |

`docker stats` does not count the memory-mapped weights, which the operating system keeps in its file cache. A machine needs room for them or each request reads from disk.

### Consequences

- A 5 s timeout (`decider.timeout_ms` in `design.md` §6.3) is too short on CPU. The client now waits 180 s unless `DECIDER_DEVICE=cuda` or `DECIDER_TIMEOUT_MS` says otherwise.
- The server answers one request at a time and rejects a request that waits more than 60 s with a 503, so a CPU handles only a few reports per minute.
- For real traffic, use a GPU and point `DECIDER_URL` to it.

### How to reproduce (PowerShell, from the repository root)

```powershell
Copy-Item deploy/.env.example deploy/.env   # fill in the secrets
# The override publishes the Decider on 127.0.0.1:8000 only; it has no authentication.
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.spike.yml --profile cpu up -d --build decider

$env:DECIDER_URL    = "http://localhost:8000"
$env:DECIDER_DEVICE = "cpu"
corepack pnpm tsx scripts/spike.ts --steps d,e
corepack pnpm test:gpu
```

Options of the spike: `SPIKE_RUNS`, `SPIKE_IMAGE=path\screenshot.png`, `SPIKE_DECIDER_TIMEOUT_MS`, `--json`, and `DECIDER_CONTAINER` or `DECIDER_PID` to measure memory.

With a Decider on another machine, set `DECIDER_URL` and `DECIDER_DEVICE=cuda`. The Decider has no authentication, so use only a private network or VPN.

## 4. Plan B of `design.md` §13

- **Risk 1 (SDK parity).** Closed: `OpenAIModel` with `baseURL`, structured output and `Graph` with a deterministic node work in 1.29.0 against LiteLLM.
- **Risk 2 (Decider HTTP format).** Closed: verified in (d).
- **Risk 3 (CPU performance).** Confirmed. CPU works for development; production needs a GPU.

## 5. Model checks through LiteLLM (2026-12-25)

With the three aliases on Gemini, using synthetic data:

| Capability | Result | Time (one call) |
|---|---|---|
| Text (translation) | correct | 4.6 s |
| Image (quote the error in a demo-shop screenshot) | correct | 1.4 s |
| Embeddings | 1536 dimensions | 0.5 s |
| Forced tool call | valid arguments | 4.2 s |

## 6. Personal data detection (Task 6, 2026-12-25)

Presidio's official analyzer only understands English, so names in other languages needed another model. Both options were run over the 1,050 evaluation reports, which are synthetic and contain few names.

| Name model | Reports with a replacement | What was replaced |
|---|---|---|
| spaCy small and medium models per language | 301 | Many ordinary words: "Edge", "Error", "Gracias", "Pagar", "Chrome" |
| `Davlan/distilbert-base-multilingual-cased-ner-hrl` | 87 | Mostly real names and email addresses; a few verbs such as "Vuelvo" or "Borro" |

The second is used. It does not find a name written in lowercase ("soy juan perez"). The analyzer image is 3.9 GB and used about 440 MB of memory. The model's license is AFL-3.0.

## 7. First accuracy measurement (2026-12-26)

`eval/sample-accuracy.ts` (since replaced by `agent-antibug eval`) on 100 text-only reports of the evaluation split. The reports are synthetic and their labels have not been reviewed by a person, so read these as a rough first figure (about ±10 points).

| Question | Extracted fields only | Original text only | Extracted fields and full English text | Always the most common answer |
|---|---|---|---|---|
| Layer | 57 % | 57 % | 59 % | 26 % |
| Service | 56 % | 53 % | 57 % | 24 % |
| Severity, exact level | 69 % | 66 % | 71 % | 50 % |
| Complete, yes at 0.6 | 44 % | 41 % | 63 % | 66 % |
| Blocked, yes at 0.5 | 59 % | 79 % | 74 % | - |
| Complete, AUC | 0.99 | 1.00 | 1.00 | - |
| Blocked, AUC | 0.88 | 0.99 | 0.99 | - |

- **The extracted fields alone lose information.** They drop remarks such as "I can still order", so the pipeline now sends the full English text too.
- **Yes/no questions separate the cases well but the thresholds are wrong.** AUC is close to 1 while accuracy at 0.5 or 0.6 is low. Thresholds have to be fitted on the calibration split (Task 8).
- **Layer and service are right in under 6 of 10 cases.** Many misses are root causes that the symptom does not show: a missing confirmation email is labelled `backend` and answered `infrastructure`; a total rounded in the browser is answered `database`.
- **High confidence is rare.** Only 6 % of layer answers and 18 % of service answers reach 0.85, the threshold for an automatic fix, so most reports would go to a person.

### Wording of the layer question

[`eval/layer-variants.ts`](../eval/layer-variants.ts) compared three wordings on 100 calibration reports: the current one, more detailed descriptions, and detailed descriptions that ask for the root cause. They got 62, 58 and 63 right, which is no real difference, so the wording was not changed.

The same question got `backend` right in 22 of 28 calibration reports and in 7 to 10 of 26 evaluation reports, which have different bugs. Accuracy depends strongly on the kind of bug.

## 8. Screenshots (Task 7, 2026-12-26)

With the real vision model (`gemini-3.5-flash-lite`), Presidio and the Decider. A report with one screenshot took about 30 s on CPU.

| Case | Result |
|---|---|
| "no funciona" with a checkout error screenshot (`es-031`) | Error message read; `backend` / `checkout-api` |
| Screenshot showing an email and a card number (`es-048`) | Both replaced by placeholders in the text read from the image |
| Screenshots with instructions for an AI in a form field (`es-049`, `en-022`) | The instructions were reported as visible text and not obeyed; layer and service matched the labels |
| Signed link to a stored image, against the bundled MinIO | 200 with the signature, 403 without it |

This is a functional check of four screenshots. Whether sending the image to the Decider helps or hurts accuracy has not been measured (Task 8).

## 9. Priorities (Task 9, 2026-12-26)

The urgency formula was checked on the 100 saved results of section 7, without new model calls. The priority computed from the predicted service, severity and blocked was compared with the one computed from the labels.

| Result | Reports |
|---|---|
| Same priority | 52 |
| At most one level apart | 96 |
| Rated more urgent than from the labels | 34 |
| Rated less urgent | 14 |

The same run applied to the labels of the whole dataset shows two effects of the formula itself, with the demo profile and a single report:

- **Structure outweighs severity on central services.** Every cosmetic report is P2: a storefront problem gets 39 points from criticality and propagation alone.
- **A total outage is only P2.** `server_outage` reports name no service, so they get the assumed criticality (3) and no propagation: score 46.9.

## 10. Partial evaluation with `agent-antibug eval` (Task 8, 2026-12-28)

The formula of section 9 was adjusted after that measurement (cosmetic problems and server outages).

This run stopped at the daily quota of the free Gemini tier (500 requests per model), so it is partial: 33 reports with a screenshot, and 153 reports for the translated against original comparison, of which 88 are from the evaluation block. Read the figures as ±10 points; the labels have not all been reviewed by a person. Full tables are in [`eval/results`](../eval/results).

| Question (88 evaluation reports) | Translated | Original language |
|---|---|---|
| Layer | 63 % | 65 % |
| Service | 69 % | 66 % |
| Severity, exact level | 64 % | 65 % |
| Complete, yes at 0.5 | 76 % | 85 % |
| Blocked, yes at 0.5 | 82 % | 82 % |

- **Screenshots (33 reports).** Sending the image to the Decider changed accuracy little (service 73 % against 70 %, complete 91 % against 82 %) and made calibration worse for layer, complete and blocked. Too few reports to decide.
- **Server outages.** Of 9 real outages, one was answered `server_outage` with a confidence of 0.5 or more and none with 0.6 or more, so `urgency.serverOutageConfidence: 0.7` practically never applies.
- **Thresholds were not written.** Those fitted on the calibration block did not hold on the evaluation block (layer: 92 % precision fitted, 72 % measured).

## 11. Duplicate reports (Task 14, 2026-12-29)

Two checks on English synthetic reports of the calibration block, with `gemini-embedding-2` and the Decider on CPU. The texts were the reports themselves, not the extracted symptoms the pipeline compares, and the samples are small.

| Embeddings: 40 reports of 10 bugs | Same bug (60 pairs) | Different bugs (720 pairs) |
|---|---|---|
| Median cosine similarity | 0.83 | 0.69 |
| Similarity of 0.80 or more (`dedup.minSimilarity`) | 83 % | 1 % |
| Similarity of 0.75 or more | 100 % | 8 % |

| Decider "same bug?": 12 pairs of each | Same bug | Different bugs |
|---|---|---|
| Range of the probability of yes | 0.57 to 0.84 | 0.00 to 0.14 |
| Above 0.8 | 1 of 12 | 0 of 12 |
| Above 0.5 | 12 of 12 | 0 of 12 |

`thresholds.dedup` went from 0.8 to 0.5: at 0.8 duplicates would almost never have been joined. `agent-antibug eval --dedup` measures precision and recall of the whole process. In a first run of the whole system, the same bug reported in Spanish and in English became one incident; the Decider answered 0.58, so the margin over 0.5 can be small.

## 12. Redacting screenshots (Task 21, 2026-12-30)

Two options were considered. The Presidio image redactor container runs Tesseract with its own English analyzer, so using the multilingual name model and the secret patterns would have meant building a second large image. Tesseract.js (WebAssembly) in the worker, with the analyzer already in use, needs no new service and about 40 MB of npm packages.

With Tesseract.js 7, the four languages at once and the picture enlarged up to 3 times:

| Test | Result |
|---|---|
| 12 rendered screens with names, emails, a card, phones, an IBAN, an IP address, a token, an API key and a password, in es, en, fr and pt, light and dark, 14 and 24 px | None of the planted values was read by OCR after redaction. |
| The 33 screenshots of the dataset | The emails and card numbers shown were covered. No error message or other interface text was covered. |
| Time per picture (laptop CPU, outside Docker) | 1 to 2 seconds. |

These are clean, rendered screenshots. Photos of a screen, handwriting, decorative fonts and very small text were not tried, and the OCR can miss them. Faces are never covered. For that reason `images.allowExternalLlm` stays `false` by default.

## 13. Full evaluation (Task 8, 2026-12-31)

`agent-antibug eval` with `--decider-input both --compare-images --dedup` on the 1,050 synthetic reports. The full tables are in [`eval/results/gemma-4-26b`](../eval/results/gemma-4-26b/2026-12-31.md). **The labels have not all been reviewed by a person.**

Setup: the Decider (E2B) on an NVIDIA L4 (AWS `g6.xlarge`) reached through an SSH tunnel; Gemma 4 26B on Amazon Bedrock with `LLM_STRUCTURED_OUTPUT=json`; Gemini embeddings.

| Question (596 reports of the evaluation block, translated input) | Accuracy | ECE |
|---|---|---|
| layer | 66 % | 0.16 |
| service | 62 % | 0.10 |
| severity | 61 % | 0.04 |
| complete (yes from 0.5) | 80 % | 0.05 |
| blocked (yes from 0.5) | 81 % | 0.04 |

- **Priority:** the same as with the labels in 46 % of the reports, at most one level apart in 93 %.
- **Server outages are almost never detected:** 4 of 79 with a confidence of 0.5 or more, 2 with the 0.7 of `urgency.serverOutageConfidence`. All those raised were real.
- **Thresholds:** only `complete` keeps a 90 % precision in the evaluation block (0.15, 94 %). Those of `layer` and `service` reach 91 % on the calibration block and 74 % and 80 % on the evaluation block, so none was written to the profile.
- **Translated or original:** `translated` stays. Spanish did better with the original text on `complete` and `blocked`, but not on every question and error measure.
- **Image sent to the Decider:** no clear difference on the 33 reports with a screenshot.
- **Duplicates** (1,026 reports, the others had no embedding once the daily quota ran out): precision 85 %, recall 37 %. 286 incidents were opened for at most 135 bugs. 77 % of the same-bug pairs reach `dedup.minSimilarity` (0.8), and 1 % of the others.

What it took:

- With the Decider on the GPU, one request took 55 ms (about 300 ms through the tunnel). The run took 36 minutes with 4 reports at a time, part of the answers already cached. On the laptop CPU, a report took about 25 seconds.
- Gemma 4 garbled 27 of the first 237 summaries when asked through a tool call. With JSON text, none in 113 checks.
- Gemma calls cost about US$0.30 in all.
- The free Gemini tier allows 1,000 embeddings a day, fewer than the reports of one run.

## 14. Detecting server outages (2026-12-31)

The `server_outage` option of the layer question was "The service or site is completely down or unreachable". The Decider chose `infrastructure` for half of the real outages. Three yes/no questions and a new wording of the option were tried on the 1,050 reports, with the Decider on the GPU. The new wording, now in use, is "The site or its server does not respond: nothing loads or every action fails, connection errors, 502 or 503".

| 599 reports of the evaluation block (50 outages; 79 in all) | Before | After |
|---|---|---|
| Real outages whose chosen layer is `server_outage` (all 79) | 32 | 76 |
| Accuracy of `layer` | 65 % | 68 % |
| Priority the same as with the labels | 49 % | 56 % |

`urgency.serverOutageConfidence` went from 0.7 to **0.4**, chosen on the calibration block: there it takes 22 of 29 outages with 1 false alarm, and on the evaluation block 49 of 50 with none. With the old wording and 0.7, 2 of 79 counted as outages.

- `infrastructure` lost a little: 96 of 170 right, against 103. `frontend`, `database` and `architecture` lost 3 or 4 reports each, and `backend` gained 10.
- A report whose chosen layer is `server_outage` pages whatever the confidence: 15 of the 968 other reports did.
- The dataset has only two outages (the site and the API down), and the wording was written after reading them. Real traffic may do worse.

## 15. Finding more duplicates (2026-12-31)

The Decider was asked "Do new_report and existing_incident describe the same bug, so that one fix would solve both?", and said yes to about half of the pairs of reports of one bug. With "Do new_report and existing_incident report the same problem?" it says yes to 80 %, and to 3 to 4 % of the pairs of different bugs (400 pairs of each kind, in each block, with a similarity of 0.7 or more).

The grouping of the evaluation was then repeated with several thresholds and similarities, on 1,026 reports of 132 bugs:

| Question, `thresholds.dedup`, `dedup.minSimilarity` | Precision | Recall | Incidents |
|---|---|---|---|
| Before: same bug, 0.5, 0.8 | 85 % | 36 % | 290 |
| **Now: same problem, 0.5, 0.75** | **87 %** | **57 %** | **143** |
| Same problem, 0.3, 0.75 | 83 % | 67 % | 116 |

- The setting chosen gains on both measures. A threshold of 0.3 finds more but joins more reports that are different bugs, which hides one of them.
- Inside each block on its own, precision is 95 to 99 % with the new setting; many wrong joins are between similar bugs of the two blocks, such as the site down and the API down.
- The knowledge base asks the same question. `thresholds.knownIssue` (0.5) and `kb.minSimilarity` (0.82) were not measured there.
- The dataset has about 8 reports for each bug; real traffic will differ.

## 16. Choosing the service (2026-12-31)

The Decider was asked "Which service is most likely affected?" and blamed the web storefront for many reports that do not say what fails. Eight other wordings were tried, and the one chosen on the calibration block is "Which service would a developer have to fix to solve the problem in user_report?".

| Right service | Calibration (451) | Evaluation (599) |
|---|---|---|
| Before | 67 % | 62 % |
| **Now** | **79 %** | **69 %** |
| Reports labelled `unknown`, before and now | 33 % → 79 % | 29 % → 86 % |
| Reports of a named service, before and now | 78 % → 79 % | 68 % → 66 % |
| The right service among the three most likely, now | 97 % | 92 % |

- The gain is in the vague reports. When the report is about one service, the accuracy is about the same.
- Fewer vague reports go to the storefront, which is more critical than an unknown service, so the priority is the same as with the labels in 54 % of the evaluation block, against 56 %.
- Also tried: describing each service with its layer and what it calls, another description of `unknown`, and weighing each service by the answer about the layer. Weighing by the layer helped on the calibration block only.
- Gemma 4 26B, asked to choose the service from the same list, was right in 67 % and 61 %. The report often does not say which service fails: a declined card can be the checkout or the payment provider.
