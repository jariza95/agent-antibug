# Agent Antibug

A self-hosted bug triage agent written in TypeScript. The command is `agent-antibug`. It receives reports from channels such as Slack or email, with screenshots and in any language, classifies them, computes their urgency, routes them to the responsible team and, in low-risk cases, proposes a fix as a draft Pull Request.

> **Under development.** Today, system profile discovery, validation and approval, triage and prioritization of reports with screenshots, from the command line, the report API, Slack or email, grouping of duplicates, routing to GitHub Issues and alerts, production errors from Sentry, the demo shop and the evaluation dataset work. The fix agent and Discord are not implemented yet.

## How it will work

```mermaid
flowchart LR
  C[Slack · email · Discord · API] --> N[Normalize, remove personal data and translate]
  N --> D[Classify with Strands Decider]
  D --> U[Deduplicate and compute urgency]
  U --> R{Route}
  R -->|missing information| F[Follow-up question]
  R -->|urgent| P[Page the owners]
  R -->|default case| H[Issue for a person]
  R -->|low risk and high confidence| A[Fix agent · draft PR]
```

- **Closed decisions** (layer, service, severity, duplicates): [Strands Decider](https://github.com/strands-labs/strands-decider), a model that returns probabilities instead of text.
- **Generative work** (translation, screenshot reading, extraction, fixes): the LLM of your choice, through [LiteLLM](https://docs.litellm.ai/).
- **Urgency and routing:** deterministic code, configured with your system profile, so that every priority can be explained.

### Design safety rules

- When in doubt, a person decides. The AI only opens draft Pull Requests and never merges.
- P0 and P1 cases, and architecture, database or infrastructure cases, never go to the AI.
- The text and images of a report are treated as data, never as instructions.
- Personal data is removed before anything is sent to an external provider.

## Status

| Part | Status |
|---|---|
| Monorepo, CI, Docker Compose and `/health` | Done |
| Demo shop and evaluation dataset | Done; human review of the labels is pending |
| System profile and `agent-antibug profile` commands | Done |
| Generating the profile from a repository and approving it | Done |
| Decider client and `agent-antibug classify` | Done |
| Personal data removal, translation, extraction and `agent-antibug triage` | Done |
| Screenshot processing: validation, sanitizing, vision and private storage | Done |
| Personal data covered in screenshots before any model reads them | Done |
| Urgency from P0 to P4, with an explanation | Done |
| Full evaluation and calibration | Measured; the labels are not reviewed yet |
| Persistence, report API and worker | Done |
| Slack, with follow-up questions | Done; not yet tried against a real workspace |
| Routing, GitHub Issues and alerts | Done; not yet tried against real GitHub |
| Email, by IMAP or an inbound webhook | Done; tried with a test mail server |
| Discord | Pending |
| Deduplication of reports into incidents | Done |
| Production errors from Sentry | Done; not yet tried against real Sentry |
| Resolved incidents: notices to reporters, knowledge base and regressions | Done; not yet tried against real GitHub |
| Fix agent: draft Pull Requests from a Docker sandbox | Done; tried on the demo shop, not yet against real GitHub |
| Dashboard: incidents, review queue and failed reports | Done |
| Corrections, metrics and evaluation from feedback | Done |
| First published release | Pending |

The pipeline was tried with the real Decider on a CPU, a real LLM and Presidio. On 1,050 synthetic reports, the layer was right 66 % of the time and the service 62 %, not enough to act without a person. Measurements are in [`docs/spike-results.md`](docs/spike-results.md).

## Requirements

- Node.js 20.19 or later (see `.nvmrc`).
- pnpm 10. Enable it with `corepack enable`; the exact version is in the `packageManager` field.
- Docker and Docker Compose, for the full deployment.
- A language model with text, image and embedding support, from any provider or a local server. See [Choose your model](#choose-your-model).
- For a local Decider: about 10 GB of disk and, as measured on an 8-core CPU, 15 to 40 seconds per report. Real traffic needs a GPU, which can be on another machine.

## Getting started

```bash
corepack enable
pnpm install

pnpm lint        # ESLint
pnpm typecheck   # Strict TypeScript
pnpm test        # Vitest
pnpm test:int    # Integration tests with Postgres, Redis and MinIO containers (needs Docker)
```

The API and the worker need their data services, so run them with [Docker Compose](#deployment-with-docker-compose).

## System profile

Agent Antibug learns about each project through a `system-profile.yaml`: services, dependencies, criticality, owners and thresholds. There is a [complete example](examples/demo-shop/system-profile.yaml).

```bash
pnpm agent-antibug profile validate examples/demo-shop/system-profile.yaml
pnpm agent-antibug profile show examples/demo-shop/system-profile.yaml
```

Without a file argument, the commands use `system-profile.yaml` from the current folder. For editor autocompletion, use [`docs/system-profile.schema.json`](docs/system-profile.schema.json).

### Generate it from your repository

```bash
pnpm agent-antibug onboard ../my-repo                                   # writes system-profile.draft.yaml
pnpm agent-antibug profile approve system-profile.draft.yaml --by you   # writes system-profile.yaml
```

`onboard` reads Docker Compose files, Kubernetes manifests, `package.json`, Python, Go and Maven manifests, OpenAPI specs, database migrations and `CODEOWNERS`. It only reads files inside the folder you give it and runs nothing from it. Every value in the draft says where it came from and how reliable it is.

Treat the draft as a starting point. Criticality is always yours to decide, one process is one service (split it if your modules need separate owners), external providers are not detected, and automatic fixes start disabled. Approval fails until every required field is filled in, and editing the file afterwards requires approving it again.

## Classify a report

With `deploy/.env` filled in, start the Decider and publish it on `127.0.0.1` only (it has no authentication). The first start downloads about 10 GB.

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.spike.yml --profile cpu up -d --build decider
pnpm agent-antibug classify "Checkout returns 500" --profile examples/demo-shop/system-profile.yaml
```

It prints the likely layer and service with their probabilities, plus severity, frustration and whether the report is complete and blocking. Add `--image screenshot.png` to include a screenshot. Set `DECIDER_URL` to use a Decider elsewhere. `classify` is for trying the model: unlike `triage`, it sends the text and the images as you give them, with personal data included.

## Triage a report

With `deploy/.env` filled in, start the services it uses and publish them on `127.0.0.1` only:

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.spike.yml --profile cpu up -d --build decider litellm presidio-analyzer presidio-anonymizer
pnpm agent-antibug triage "El botón de pagar no hace nada" --profile examples/demo-shop/system-profile.yaml
```

Add screenshots with `--image` (repeatable):

```bash
pnpm agent-antibug triage "it does not work" --image eval/images/es-031.png --profile examples/demo-shop/system-profile.yaml
```

The command removes personal data with Presidio before anything leaves your machine, translates the report to English, extracts the symptom and classifies it. It prints JSON with the original text, the English text, the extracted fields, the classification, the priority and any failure flags. The first build of Presidio downloads about 4 GB.

Names are found by a multilingual model and can be missed, especially when written in lowercase. Emails, phones, cards, IBANs, IP addresses and tokens are matched by patterns.

### Priority

Every report gets a score from 0 to 100 and a level from P0 (most urgent) to P4, computed by code from the profile: severity, criticality of the service, how far its failure spreads, number of reports, whether the user is blocked, errors seen by observability, frustration and known workarounds. No model is involved, and the output says which factors weighed most:

```
P1 (score 72.2): critical severity (25.0) · checkout-api criticality 5/5 (25.0) · affects 1 dependent service and 1 critical flow (14.0). No workaround.
```

Two rules adjust the sum:

- Below "major" severity, the criticality of the service and the spread of its failure count less, so a cosmetic problem does not rise just because of where it is.
- A report classified as a server outage with a confidence of 0.4 or more counts the highest criticality and spread, even if no service was recognized.

Weights, cutoffs and `serverOutageConfidence` are under `urgency` in the profile.

### Screenshots

Only PNG, JPEG and WebP are accepted, judged by their content. Each image is re-encoded, which removes EXIF data such as the location, and resized. The limits are set under `images` in the profile.

> **Personal data is covered in the picture before a model sees it.** Antibug reads the text of the screenshot with Tesseract on your machine (Spanish, English, Portuguese and French, with nothing downloaded), finds personal data and secrets in it with Presidio, and paints black boxes over them. The vision model and the Decider only get that copy. If a picture cannot be checked, no model gets it.
>
> This only covers text that the OCR reads and Presidio recognizes. Faces, photos, postal addresses, handwriting and hard-to-read text stay as they are. For that reason `images.allowExternalLlm` is still `false` by default: the vision step is skipped unless `images.localVisionModel` names a model of your own. Set it to `true` if that risk is acceptable for your screenshots.
>
> The stored screenshot is the original, which only `triager` and `admin` can see in the dashboard.

## Evaluate accuracy

`eval` runs the whole pipeline on a labeled dataset and reports, for each question, accuracy, calibration error (ECE, 10 bins) and precision against coverage, by language and with or without a screenshot. With the services of [Triage a report](#triage-a-report) running:

```bash
pnpm agent-antibug eval --profile examples/demo-shop/system-profile.yaml --limit 100
```

| Option | Use |
|---|---|
| `--dataset <file>` | Labeled reports in the format of [`eval/dataset.jsonl`](eval/README.md), which is the default. |
| `--limit <n>` | A fixed random sample of `n` reports. Without it, all of them. |
| `--decider-input both` | Compares the Decider reading the translation with it reading the original text. |
| `--only-images --compare-images` | Measures the reports with screenshots, with and without sending the image to the Decider. |
| `--models name=url,...` | Compares Decider models, one server each. |
| `--dedup` | Also groups the reports as they would arrive and measures precision and recall against their `dup_group`. |
| `--from-feedback` | Adds the reports of the incidents a person [corrected or confirmed](#corrections) in the dashboard, scoring only the layer and service they checked. Needs `DATABASE_URL` and `ANTIBUG_DATA_KEY`. |
| `--target-precision 0.9` | Precision the suggested thresholds must reach. |
| `--write` | Writes the suggested `thresholds` (and `decider.input`) in the profile, which then has to be approved again. |

The results go to `eval/results/<date>.md` and `.json`. Thresholds are fitted on the calibration block and checked on the evaluation block.

Answers are cached in `eval/cache`, so a run that stops, for example at the daily quota of a provider, goes on where it was when repeated, and repeating a finished run costs nothing. Delete the folder after changing models behind the same name. `--llm-per-minute` (12 by default) keeps within a provider's rate limit. On an 8-core CPU, a report takes about 20 seconds for each Decider input.

## Report API

Set at least one key in `deploy/.env`, as `name:secret` with a secret of 24 characters or more:

```bash
ANTIBUG_API_KEYS=ci:paste-the-output-of-openssl-rand-hex-32
```

With the containers [running](#deployment-with-docker-compose), send a report and read the result:

```bash
curl -H "Authorization: Bearer $KEY" -F "text=I cannot pay, the button does nothing" \
  -F "image=@eval/images/es-031.png" -F "message_id=ticket-42" localhost:8080/v1/reports
# 202 {"id":"…","status":"queued","attachments":[{"status":"accepted"}]}

curl -H "Authorization: Bearer $KEY" localhost:8080/v1/reports/<id>       # status, incidentId and triage
curl -H "Authorization: Bearer $KEY" localhost:8080/v1/incidents/<id>     # priority, explanation and history
```

| Field | Use |
|---|---|
| `text` | The report, up to 20,000 characters. Required unless an image is sent. |
| `image` | A screenshot. Repeat the field for more. |
| `message_id` | Your id for the report, or send an `Idempotency-Key` header. Sending it again returns the first report with `200` instead of creating another one. |
| `reporter` | Who reported it. Stored encrypted. |

- The key can also go in an `X-API-Key` header. Each key only sees its own reports and incidents.
- A key may make 60 requests per minute (`RATE_LIMIT_PER_MINUTE`).
- The original text and the reporter are encrypted in the database and are not returned by the API.
- A report is `queued`, then `triaged` or `failed` (`awaiting_info` while a Slack reporter is asked for details). While Presidio is down, nothing is sent anywhere and the report is retried for about two hours. If the Decider is still down on the third attempt, the report is triaged with cautious values and flagged.
- Jobs that give up are kept in a dead letter queue (`dead`, with the Redis prefix `antibug`).
- Every question asked to the Decider is logged with its answer.

## Slack

Messages in a Slack channel become reports. The bot acknowledges each one in its thread, and after the triage replies there with the priority and the likely area, in the reporter's language. If a report is too vague, it asks for what is missing and triages it again with the answer.

1. [Create a Slack app](https://api.slack.com/apps) with the bot scopes `chat:write`, `files:read`, `channels:history` and `groups:history`, and install it in your workspace.
2. Put its signing secret and bot token in `deploy/.env` as `SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN`, and start the [containers](#deployment-with-docker-compose).
3. Give Slack a public HTTPS address for your server, through a reverse proxy or a tunnel. Forward only `/webhooks/slack`: nothing else has to be reachable from the internet.
4. In the app's event subscriptions, set the request URL to `https://<your-address>/webhooks/slack` and subscribe to the bot events `message.channels` and `message.groups`.
5. Invite the bot to a channel. Set `SLACK_CHANNELS` to a list of channel ids if it should read only some of the channels it is in.

- Only signed requests less than 5 minutes old are accepted.
- Only the reporter's replies in a thread are added to the report. Messages from bots and edits are ignored.
- The bot asks at most `followUp.maxRounds` times (2). Without an answer in `followUp.timeoutHours` (24), the report goes on with what there is.
- It never waits for an answer when the report is P0 or points to a server or infrastructure failure.
- A report counts as vague when the Decider's "complete" answer is below `thresholds.complete`.
- Replies that arrive after the triage has finished are stored, but do not change it yet.

## Routing

Code decides who handles each incident; the first rule that matches wins, and the decision is stored with its reason:

| Route | When |
|---|---|
| Ask the reporter | The report is incomplete and there is a way to answer (Slack). |
| Page | P0, a server outage or an infrastructure problem. An alert goes to `routing.pageChannel`. |
| Person | Database or architecture, a failed step, missing information, confidence below `thresholds.aiFixConfidence`, P1, or a service without automatic fixes. |
| AI fix | A confident frontend or backend problem, P2 to P4, in a service that allows it. See [Fix agent](#fix-agent). |

`routing.extraRules` in the profile can add rules that send to a person or page, never one that reaches the AI. Incidents with a confidence below `thresholds.reviewQueue` are marked for review.

## GitHub Issues

Every incident becomes an issue in the repository of its service, labeled `antibug`, `layer:…`, `service:…` and `priority:…`. It has the summary, steps, environment, what the screenshots show, and why it got its priority and route. Images and the original text are never sent, and everything taken from a report goes in code blocks, so it cannot mention people or embed links.

1. [Create a GitHub App](https://github.com/settings/apps/new) with the repository permissions **Issues: read and write** and **Metadata: read-only**, and install it in your repositories. To also [close the loop](#closing-the-loop), add **Pull requests: read-only** and the webhook described there; otherwise leave the webhook off. The [fix agent](#fix-agent) needs **Contents** and **Pull requests: read and write**.
2. Generate a private key and set `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` in `deploy/.env`, with the key in one line and `\n` for each line break.
3. Set `repo.fullName` of each service in the profile, and approve it again.

- Owners that are users (`@ana`) are assigned. Teams (`@org/team`) are only mentioned, since GitHub cannot assign them.
- If GitHub fails, the incident waits as `sync_pending` and is tried again every 10 minutes. Rate limits are respected.
- An alert names the owners by their GitHub handle; it does not mention them in Slack.
- The issue links to `<project.dashboardUrl>/incidents/<id>`, the incident's page in the [dashboard](#dashboard).

## Fix agent

For an incident routed to the AI, the `fixer` service tries to fix the bug and opens a **draft** Pull Request. It is off by default. To turn it on:

1. Give the GitHub App **Contents: read and write** and **Pull requests: read and write**.
2. In the profile, set for each service `aiFix.enabled`, `image`, `setupCommand` and `testCommand`, and approve it again.
3. Add `fix` to `COMPOSE_PROFILES` in `deploy/.env` (`COMPOSE_PROFILES=cpu,fix`). To use a code model, set `LLM_FIX_MODEL`.

An attempt works like this:

1. The repository is downloaded at the default branch into a Docker sandbox. `setupCommand` installs the dependencies, and the tests must already pass.
2. An agent searches and reads the code, writes a test and changes the code, only under the paths of the service and within `aiFix.maxFiles`, `maxTokens` and `maxMinutes`.
3. On a fresh copy, the new test has to fail without the change, and all the tests have to pass with it. Only then is the Pull Request opened, on an `antibug/` branch, with what was changed and why.
4. Otherwise the reason is written on the issue and the incident goes to a person. Each incident gets one attempt.

Antibug never pushes to the default branch, merges, or marks a Pull Request as ready. Merging it closes the issue and [resolves the incident](#closing-the-loop).

**Before you turn it on:**

- **Parts of your code are sent to the language model.** Secrets that Antibug recognizes are hidden first, but do not rely on it.
- In the sandbox, code runs as a user without privileges or capabilities, with a read-only system, limits of CPU, memory and processes, and no credentials. **Only `setupCommand` has network access**, on the files as they are in your repository.
- The `fixer` reaches Docker through a proxy that allows only some of its API. The proxy does not check what a request asks for, so **whoever controls the `fixer` controls the host**. Run it on a machine where that is acceptable.
- Containers are not virtual machines. For repositories you do not trust, use a stronger isolation.
- A passing test does not prove the fix is right. Review every Pull Request.

## Email

Mail sent to a mailbox becomes a report, with its attached and embedded screenshots. The sender gets an acknowledgement and then the result, in the same thread and in their language, and is asked for details if the report is vague.

Set `EMAIL_ADDRESS`, `IMAP_URL` and `SMTP_URL` in `deploy/.env`. The `worker` reads the unread messages of the inbox every 30 seconds and marks them as read once stored. Use a mailbox dedicated to this.

With Mailgun you can skip IMAP: create an inbound route that forwards to `https://<your-address>/webhooks/email/mime`, and set `MAILGUN_SIGNING_KEY`. The `api` accepts only signed requests less than 5 minutes old, each once.

- Automatic messages (out of office, bounces, mailing lists, `no-reply`) and the mailbox's own messages are ignored, and replies are marked `Auto-Submitted`, so that no loop starts.
- Only the reporter's replies are added to a report. The quoted messages and the signature are removed from them.
- One address may open 10 reports an hour (`EMAIL_MAX_PER_HOUR`).
- The sender of a message can be forged, and Antibug does not check SPF or DKIM: rely on your mail provider for that.

To try it locally, `deploy/docker-compose.spike.yml` has a test mail server; its comment shows the settings.

## Duplicates

Reports of the same bug end up in one incident, whatever their channel or language. The symptom and error messages are turned into an embedding and compared with the open incidents of the last `dedup.windowHours` (72). Those with a similarity of `dedup.minSimilarity` (0.75) or more are shown to the Decider, and the report joins the most likely one above `thresholds.dedup` (0.5).

When a report joins:

- The priority is computed again from all the reports: the worst severity, any blocked user and the number of reports. It never goes down because of a new report.
- The route stays as strict as it was, or gets stricter.
- The issue gets a comment and its `priority:` label is updated, without touching the other labels.
- A Slack reporter is told that the problem was already reported, and is not asked questions about it.

If the embedding or the Decider fails, the report opens its own incident. A person can [split or merge incidents](#corrections) in the dashboard.

## Closing the loop

When the fix is released, Antibug tells everyone who reported the bug and remembers it.

1. In the GitHub App, set the webhook URL to `https://<your-address>/webhooks/github` with a secret of 24 characters or more, and subscribe to the **Issues** and **Pull request** events. Only that path has to be reachable from the internet.
2. Set the same secret as `GITHUB_WEBHOOK_SECRET` in `deploy/.env`, and restart the `api`.

An incident is resolved when its issue is closed as completed, or when a Pull Request that says it closes the issue (`Fixes #12`) is merged into the default branch. Only signed requests are accepted.

- Each reporter by Slack or email is told in their language, where they wrote. Reports sent through the API have nobody to tell.
- The language model writes an entry for the knowledge base, in English: symptom, cause, fix and workaround. It reads the Pull Request and the comments of the issue after personal data is removed.
- A new report that looks like a resolved incident (`kb.minSimilarity`, 0.82) and that the Decider confirms (`thresholds.knownIssue`, 0.5) opens it again as a regression: the priority goes up at least one level, the issue is reopened, and the reporter gets the workaround if there is one.

A report sent after the merge but before your deployment also counts as a regression: Antibug does not know when you deploy.

## Production errors

With Sentry configured, Antibug looks up the unresolved errors of the likely services in the `observability.windowMinutes` (60) before each report. The Decider sees them when classifying, they weigh in the priority, and the issue lists them with their links. Error titles go through the same removal of personal data as reports.

1. Create a Sentry token with the `event:read` scope and set `SENTRY_AUTH_TOKEN` and `SENTRY_ORG` in `deploy/.env`.
2. In the profile, give each service its `sentry.project` and, if several share a project, `sentry.tags`.

The "error rate" of the formula is the volume of events in the window, from 0 with none to 1 at `observability.errorEventsCap` (100); it is not a share of failed requests. If Sentry does not answer, the report is triaged without it and the explanation says so. The extra lookup costs one more Decider request per report.

## Dashboard

The API serves a dashboard at `http://localhost:8080`: incidents with filters, their reports, screenshots, decisions and history, the review queue and the reports that failed, with a button to retry them.

Create the first user inside the container; it asks for a password of 12 characters or more:

```bash
docker compose -f deploy/docker-compose.yml exec api node --import tsx packages/db/src/create-user.ts you@example.com admin
```

With a database reachable from your machine, `pnpm agent-antibug user create you@example.com --role admin` does the same.

| Role | Can |
|---|---|
| `viewer` | See incidents, the English text without personal data, decisions and history. |
| `triager` | Also see the original text, the reporter and the screenshots (the originals, without redaction), correct incidents, use the review queue and retry failed reports. |
| `admin` | The same as `triager` for now. |

Passwords are stored with Argon2id, sessions last 8 hours, forms carry a CSRF token and logins are rate limited. Outside `localhost` the session cookie is only sent over HTTPS, so put the dashboard behind a TLS proxy. Every view of an incident with its original text is recorded in the audit log.

### Corrections

On the page of an incident, a `triager` can:

- **Change the layer, service or priority.** Urgency and route are computed again, and a route never becomes less strict. A priority set by hand stays, also when more reports join, until someone changes it; the incident still shows what the formula says.
- **Confirm** that the layer and service are right.
- **Split** a report into an incident of its own, when it is a different bug.
- **Merge** an incident into another, when both are the same bug.

Each correction is kept next to what Antibug had decided. The GitHub issue gets a comment and its `layer:`, `service:` and `priority:` labels are updated. The issue stays in the repository where it was opened, and the issue of a merged incident is not closed for you.

### Metrics

The Metrics page shows the average triage time, how often the layer and service were right among those people corrected or confirmed, and the number of incidents and reports by service, layer, language and channel. The precision only covers what somebody checked, so it leans low if people mostly open the incidents that look wrong.

To measure the pipeline again with those labels, run [`eval --from-feedback`](#evaluate-accuracy). It reads the English text without personal data.

## Choose your model

Antibug talks to models only through [LiteLLM](https://docs.litellm.ai/docs/providers), so you can use any provider it supports, a local server such as Ollama, or any OpenAI-compatible endpoint. Set it in `deploy/.env`:

```bash
LLM_API_KEY=your-key
LLM_CHAT_MODEL=openai/gpt-4o-mini
LLM_EMBED_MODEL=openai/text-embedding-3-small
```

The default is Google Gemini, which has a free tier for development with synthetic data. [`deploy/.env.example`](deploy/.env.example) shows other providers, local models and how to use a different one for vision or embeddings.

Antibug asks for structured answers as tool calls. Some models garble them: with `LLM_STRUCTURED_OUTPUT=json` it asks for JSON text instead. Gemma 4 on Amazon Bedrock needs it: in a test on 40 reports, one of each 40 answers was still garbled or cut short with tool calls, and none with JSON.

## Deployment with Docker Compose

> CI validates the Compose configuration but does not start it.

```bash
cp deploy/.env.example deploy/.env    # fill in the secrets and the LLM key
docker compose -f deploy/docker-compose.yml up -d --build
```

Put the approved `system-profile.yaml` in `deploy/profile/`. Until then `/health` responds 503 with `profile: not_approved`, and no report is processed.

`api` and `worker` check their data services when they start, and stop with a message that says what to change: Postgres needs pgvector, Redis needs `maxmemory-policy noeviction` and the bucket must be private. `/health` warns about external services used without TLS.

Each secret is explained in [`deploy/.env.example`](deploy/.env.example). For providers that need extra settings, copy [`deploy/litellm.config.yaml`](deploy/litellm.config.yaml), edit it and set `LITELLM_CONFIG`. Only the API publishes a port (8080).

## Example and evaluation

- [`examples/demo-shop`](examples/demo-shop/README.md): a shop with deliberately seeded bugs. Runs with or without Docker.
- [`eval`](eval/README.md): 1,050 labeled synthetic reports. `pnpm eval:validate` checks them.

## Layout

```
packages/
  core/          Zod models, interfaces, profile, urgency and routing (pure, no I/O)
  decider/       DecisionEngine and QuestionBuilder
  pipeline/      triage Strands Graph
  channels/      Slack, email and Discord adapters
  integrations/  GitHub, Sentry, Presidio, S3 storage
  fixer/         fix agent and Docker sandbox
  onboarding/    repository analyzers and profile draft
  db/            Drizzle schema, migrations and repositories
  api/           Fastify server
  worker/        BullMQ processors
  eval/          evaluation and calibration harness
  cli/           `agent-antibug` command
examples/demo-shop/   example system
eval/                 evaluation dataset and images
deploy/               Docker Compose and LiteLLM configuration
docs/                 documentation
```

`core`, `channels`, `decider`, `pipeline`, `integrations`, `db`, `api`, `worker`, `fixer`, `eval`, `cli` and `onboarding` have code. The other packages are empty or nearly empty for now.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)
