# Technical spike results (Task 1.6)

Script: [`scripts/spike.ts`](../scripts/spike.ts). References: `design.md` §6 (Decider format) and §13 (risks and plan B).

**Overall status: partial.** The Strands SDK side (a, b, c) was verified against its real code and types, but only with a fake Chat Completions server, not with LiteLLM. The Decider side (d, e) **could not be run** on this machine, so there is no confirmed HTTP format and no time or RAM measurements. No figure on this page is made up: whatever was not measured is listed as pending.

## 1. Environment where it ran

| Item | Value |
|---|---|
| System | Windows, ARM64 (Snapdragon X Plus X1P42100, 8 cores), 15.6 GiB of RAM |
| Node / pnpm | v24.14.0 / 10.34.10 (via `corepack pnpm`) |
| `@strands-agents/sdk` | 1.29.0 |
| `openai` / `zod` | 6.45.0 / 4.6.7 |
| Docker | client 29.2.1, **daemon not running** (no container could be started) |
| Python / NVIDIA GPU | not installed (`strands-decider` could not be run outside Docker) |
| LiteLLM, Decider, API keys | not available |

## 2. Summary by step

| Step | What was tested | Result | With what |
|---|---|---|---|
| (a) | `OpenAIModel` with `baseURL` | **Verified only with stub** | Fake local server (not LiteLLM) |
| (b) | Structured output with Zod | **Verified only with stub** | Fake local server (not an LLM) |
| (c) | 2-node `Graph`, one node deterministic, with `invocationState` | **Verified** (deterministic nodes, no network) and **verified with stub** (deterministic to `Agent`) | No network / stub |
| (d) | Decider HTTP format (`choice`, `noul`, `score`, with and without `images`) | **Not run** (skipped because `DECIDER_URL` was missing) | Script logic tested against a throwaway fake responder, which says nothing about the real Decider |
| (e) | Time with 1 and 6 questions, and RAM, on CPU with E2B | **Not run** | Same |

"Stub" is an HTTP server that `scripts/spike.ts --stub` starts on `127.0.0.1` and that replies with fixed data to the Chat Completions protocol. It is useful to check the behaviour of the SDK, not that of LiteLLM or of any model.

### What was verified (SDK 1.29.0)

Output of `corepack pnpm tsx scripts/spike.ts --stub --steps a,b,c`: all three steps `PASS`.

**(a) `OpenAIModel` with `baseURL`.**
- With `new OpenAIModel({ api: 'chat', modelId, apiKey, clientConfig: { baseURL } })` the request arrives as `POST /v1/chat/completions`, with `Authorization: Bearer <key>` and the configured `model`.
- `baseURL` goes inside `clientConfig`, not as a top-level option (confirmed in `OpenAIModelOptions`).
- `api: 'chat'` must be passed. The SDK default is the Responses API, which LiteLLM may not expose the same way for every provider.
- **Not verified:** that LiteLLM accepts those requests and that the `antibug-chat` alias responds.

**(b) Structured output with Zod.**
- `new Agent({ structuredOutputSchema: ExtractionSchema })` sends the schema as a tool (`strands_structured_output`) with its JSON Schema (correct `required` fields). `result.structuredOutput` returns the validated object, which the script validates again with `ExtractionSchema.safeParse`.
- `result.structuredOutput` is typed generically, so it is worth passing it through the Zod schema again to get the inferred type.
- **Important finding for Task 6.3:** if the model returns off-schema data and no limits are set, the SDK **retries forever**. The stub received between 195 and 226 calls in 1.5 s until cancellation. With `limits: { structuredOutputAttempts: N, turns: M }` in `invoke()`, the call ends with `stopReason: 'limitStructuredOutputAttempts'` and `structuredOutput === undefined`, without throwing. That is how the `extraction_failed` flag is implemented. This does not contradict the design, but Task 6.3 must set those limits (the SDK documentation for `InvokeLimits` says so explicitly).
- **Not verified:** that the model behind `antibug-chat` calls the structured output tool correctly through LiteLLM (depends on the provider and on `drop_params`).

**(c) `Graph` with a deterministic node and `invocationState`.**
- The SDK has no "function" node. A deterministic node is written as a subclass of `Node` (exported from `@strands-agents/sdk/multiagent`, not from the root) with `async *handle(input, state, options)`. It returns `{ content: [new TextBlock(...)] }`.
- `options.invocationState` is the same object that was passed to `graph.invoke(input, { invocationState })`: what one node writes is visible to the next one and also to the caller when it finishes (checked with `trail` and `serviceHints`).
- An `Agent` can be the second node (`new Graph({ nodes: [normalize, agent], edges: [['normalize', 'extract']] })`; the `Agent`'s `id` is the node id). It receives the previous node's output as a text block `[node: normalize]` followed by its content, and `NodeResult.structuredOutput` carries the `Agent`'s validated output.
- The SDK warns if the `Graph` does not define `maxSteps` or `timeout`. The script sets both. Task 6.4 must do the same.
- **Not verified:** behaviour when real nodes fail (Presidio, LiteLLM) or conditional branches, which were not used.

### Other SDK findings that affect the design

1. **`openai` is an optional (peer) dependency of the SDK.** Without installing it, `import '@strands-agents/sdk/models/openai'` fails with `ERR_MODULE_NOT_FOUND`. `zod` is also a peer. `@strands-agents/sdk`, `openai` and `zod` were added as root `devDependencies`. In Task 6, `openai` must be declared as a dependency of the package that creates the model.
2. **The SDK ships `HttpDecisionModel`** (`@strands-agents/sdk/decisions/http`), which speaks the System One format against `/v1/systemone`. Its code confirms the request skeleton (`{ state, model?, questions }`, with `type: 'choice' | 'noul'`, `instructions` and `criteria`). **It does not work for Antibug as it is**: it only supports `choice` questions (without per-option descriptions, it sends them as `null`) and `noul`, rejects binary content (there are no `images`) and has no `score`. The custom `HttpDeciderEngine` of Task 5.2 is still needed, as the design says.

## 3. Pending runs: (d) and (e)

### Why they were not run

- The Docker daemon was not running, so the Decider image could not be built or started.
- There is no Python or NVIDIA GPU on the machine to run `strands-decider` outside Docker.
- Even with Docker, the first run downloads about 10 GB of weights (E2B, according to `design.md` §6.3) and needs time to build the image (CPU PyTorch).

### Commands to run them (PowerShell, from the repository root)

```powershell
# 1. Configure secrets (once). Fill in POSTGRES_PASSWORD, REDIS_PASSWORD, MINIO_ROOT_PASSWORD,
#    LITELLM_MASTER_KEY and ANTIBUG_DATA_KEY; and OPENAI_API_KEY if litellm.config.yaml uses OpenAI.
Copy-Item deploy/.env.example deploy/.env

# 2. Start only litellm and the decider on CPU. The override publishes 127.0.0.1:4000 and 127.0.0.1:8000.
#    The first time it downloads ~10 GB; wait until `docker compose ps` shows the decider as healthy.
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.spike.yml --profile cpu up -d --build litellm decider
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.spike.yml --profile cpu ps

# 3. Run the spike.
$env:LITELLM_URL        = "http://localhost:4000"
$env:LITELLM_MASTER_KEY = "<same value as in deploy/.env>"
$env:DECIDER_URL        = "http://localhost:8000"
$env:DECIDER_DEVICE     = "cpu"          # only shown in the report
corepack pnpm tsx scripts/spike.ts

# 4. Shut down and remove the published ports.
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.spike.yml --profile cpu down
```

Useful options: `--steps d,e` to run only the Decider, `SPIKE_RUNS=5` for more repetitions, `SPIKE_IMAGE=path\screenshot.png` to use a real screenshot instead of the generated PNG, `SPIKE_DECIDER_TIMEOUT_MS` to extend the timeout of the first request, `--json` for machine-readable output, and `DECIDER_CONTAINER` or `DECIDER_PID` if the RAM is not detected automatically.

To repeat the format test by hand with `curl` (in PowerShell use `curl.exe`, because `curl` is an alias of `Invoke-WebRequest`), step (d) leaves the request bodies in `%TEMP%\antibug-spike\decider-6q-*.json` and shows the exact `curl` line for each one:

```powershell
curl.exe -s -X POST http://localhost:8000/v1/systemone -H "Content-Type: application/json" --data-binary "@$env:TEMP\antibug-spike\decider-6q-noimage-criteria.json"
curl.exe -s -X POST http://localhost:8000/v1/systemone -H "Content-Type: application/json" --data-binary "@$env:TEMP\antibug-spike\decider-6q-image-base64.json"
```

### With a Decider on another machine (GPU)

If the CPU turns out to be too slow, or there is not enough RAM, point to a Decider with a GPU and leave out the local service (`design.md` §6.3, `.env.example`):

```powershell
# On the machine with an NVIDIA GPU and NVIDIA Container Toolkit:
#   COMPOSE_PROFILES=gpu  ->  docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.spike.yml --profile gpu up -d --build decider-gpu
# On the spike machine (the Decider has no authentication: use only a private network or VPN):
$env:DECIDER_URL    = "http://<gpu-machine-ip>:8000"
$env:DECIDER_DEVICE = "cuda"
corepack pnpm tsx scripts/spike.ts --steps d,e
```

In the real deployment, set `DECIDER_URL` in `deploy/.env` and leave `COMPOSE_PROFILES` empty. RAM cannot be measured from the client if the Decider is remote: run `docker stats --no-stream` on that machine.

### What the script checks in each step

- **(d)** Sends 6 questions (`layer` and `service` of type `choice`; `severity` and `frustration` of type `score`; `complete` and `blocked` of type `noul`) without an image, and then with `images`. It validates the response with Zod against `design.md` §6.2 and checks that each `choice` is one of the options sent, that probabilities add up to ~1 and that the types match.
  - For `score` it first tries `criteria` as an ordered list (what the model card says). If the server rejects it, it tries `levels` and records that.
  - For `images` it first tries plain base64 strings and then data URLs, and records which one the server accepts.
  - It prints the shape of `score` (scale and fields). The exact scale has to be confirmed by hand.
- **(e)** Makes a warm-up request (separately, because of lazy loading of weights), and then `SPIKE_RUNS` rounds (3 by default) of 1 question, 6 questions and 6 questions with an image. It reports minimum, median and maximum of the time measured on the client and of the server's `latency_ms` if present. It compares the 6-question median with `decider.timeout_ms` (5000 ms by default, `design.md` §6.3) and says whether it fits. It measures RAM with `docker stats` (container whose name contains `decider`) or with `DECIDER_PID`.

### Results table (to be filled in after running)

| Measure | Value |
|---|---|
| Decider machine and device | pending |
| First request (warm-up, 6 questions) | pending |
| 1 question (median, n) | pending |
| 6 questions (median, n) | pending |
| 6 questions + image (median, n) | pending |
| Decider RAM with E2B | pending |
| Verdict against `decider.timeout_ms` = 5000 ms | pending |
| Accepted `score` format (`criteria` or `levels`) | pending |
| Accepted `images` format (plain base64 or data URL) | pending |

## 4. Memory risk to watch (estimate, not a measurement)

The model card and `design.md` §6.3 indicate about 10.3 GB of weights for E2B. This machine has 15.6 GiB in total. Docker Desktop with WSL 2 usually limits the VM to part of the host RAM (the WSL 2 default is 50%, according to Microsoft's documentation; the configuration of this Docker Desktop was not checked). If the Decider runs out of memory, there are two ways out: raise the memory limit of the Docker VM, or use `DECIDER_URL` to a machine with a GPU. Only the (e) measurement confirms it.

## 5. Plan B of `design.md` §13

- **Risk 1 (SDK parity).** No gap was found that forces applying plan B (a custom `Model` or a custom orchestrator): `OpenAIModel` with `baseURL`, structured output and `Graph` with a deterministic node work in 1.29.0. It still has to be repeated against a real LiteLLM. What has been verified so far is the SDK's behaviour, not compatibility with the proxy.
- **Risk 2 (Decider HTTP format).** Still open until (d) is run.
- **Risk 3 (CPU performance).** Still open until (e) is run. The contingency (`DECIDER_URL` to a GPU) is already documented above and in `design.md` §6.3.
- **`design.md` was not modified:** nothing incorrect was found. The findings in section 2 are implementation details for Tasks 5.2, 6.3 and 6.4.

## 6. What to retry to close Task 1.6

1. Run the commands in section 3 with Docker running.
2. Paste the summarised output into the results table.
3. If LiteLLM fails in (a) or (b) (for example, the provider does not call the structured output tool), apply plan B of `design.md` §13 and update `design.md`.
4. If `score` or `images` are not accepted in the assumed format, fix `toWire()` in `design.md` §6.1 and in Task 5.2.
