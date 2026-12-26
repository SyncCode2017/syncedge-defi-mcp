# Make.com recipes

Make (formerly Integromat) has no prebuilt module for these Actors, but every scenario is
built from the same three building blocks: **Webhooks → Custom webhook**,
**HTTP → Make a request**, and **Tools → Set variable**. Below are two complete scenarios.

Both call the Apify REST API directly:

```
POST https://api.apify.com/v2/acts/<owner>~<actor-name>/run-sync-get-dataset-items?clean=true
```

The response body is a JSON array of the Actor's dataset rows — `run-sync-get-dataset-items`
returns the items themselves, not a run wrapper.

## Keep the token out of the scenario

Create your token at
[Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations),
then pick one of these:

- **Header (recommended).** In every **HTTP → Make a request** module add a header
  `Authorization: Bearer <APIFY_TOKEN>`. Headers live in the module, so nothing shows up in
  a mapped URL.
- **Query parameter.** Add `?token=<APIFY_TOKEN>` to the URL. It works too, but the token
  then appears in Make's execution logs — prefer the header.

Never map the token into a field that is sent back to a caller (a Webhook response, a Slack
message, a log line).

## Scenario A — pre-swap token gate (webhook API)

Answers `SAFE` / `MONITOR` / `BLOCK` for one token, so any bot or form can ask before it
trades.

| # | Module | Configuration |
| --- | --- | --- |
| 1 | **Webhooks → Custom webhook** | Create a webhook named `token-gate`; Make gives you a URL. The body will be `{"token": "base:0x…", "minTvlWeth": 1}`. |
| 2 | **HTTP → Make a request** | URL `https://api.apify.com/v2/acts/syncedge_solutions~token-honeypot-detector/run-sync-get-dataset-items`, method `POST`, headers `Authorization: Bearer <APIFY_TOKEN>` and `Content-Type: application/json`, body type **JSON**, body:<br>`{"token": "{{1.body.token}}", "defaultChain": "{{ifempty(1.body.chain; "base")}}", "checkSourceCode": true}`<br>Tick **Parse response**. |
| 3 | **Router** | One branch: filter `{{2.data[1].recommendation}}` **Text operators: Equal to** `BLOCK`. |
| 4a | **Webhooks → Webhook response** | On the `BLOCK` branch: status `200`, body type **JSON**, body:<br>`{"allowed": false, "verdict": "BLOCK", "reasons": ["{{2.data[1].errors[1]}}"], "source": "syncedge_solutions/token-honeypot-detector"}` |
| 4b | **HTTP → Make a request** | On the other branch: URL `https://api.apify.com/v2/acts/syncedge_solutions~liquidity-pool-scanner/run-sync-get-dataset-items`, same headers, body:<br>`{"mode": "scan", "token": "{{2.data[1].tokenAddress}}", "defaultChain": "{{ifempty(2.data[1].chain; "base")}}", "maxPools": 5, "sortBy": "tvl"}`<br>Tick **Parse response**. |
| 5 | **Tools → Set variable** | Compute the verdict once, so the response is a one-liner. Formulas below. |
| 6 | **Webhooks → Webhook response** | Status `200`, JSON body built from the variables and the honeypot row. |

`data` is the item list of a **Parse response** result, so the honeypot row is `2.data[1]`
and the pool rows are `4b.data[]`.

Step 5 needs three variables (`bestTvl`, `verdict`, `allowed`):

```text
bestTvl : {{max(4b.data[].tvlWethEstimate)}}
verdict : {{if(4b.data[] = null; "MONITOR"; if(bestTvl < ifempty(1.body.minTvlWeth; 1); "MONITOR"; "SAFE"))}}
allowed : {{verdict = "SAFE"}}
```

`max()` over an empty array yields `null`, which lands on `MONITOR` — the same rule the
Python and n8n versions apply: no readable liquidity means "review", never "safe".

Reminder: a `BLOCK` verdict skips the pool scan, so a blocked token costs one validation
(**$0.01**); a passing token costs **$0.01** plus **$0.002** per returned pool row.

## Scenario B — Aave V3 liquidation alerts on a schedule

| # | Module | Configuration |
| --- | --- | --- |
| 1 | **Scheduling → At regular intervals** | Every 5 minutes. |
| 2 | **HTTP → Make a request** | URL `https://api.apify.com/v2/acts/syncedge_solutions~aave-v3-multichain-liquidation-risk-radar/run-sync-get-dataset-items?clean=true&maxTotalChargeUsd=0.5`, method `POST`, headers as above, body type **JSON**, body:<br>`{"mode": "alerts", "chain": "base", "maxResults": 20, "alertTypes": ["became_liquidatable", "hf_below_threshold"], "alertsWindowMinutes": 60}`<br>Tick **Parse response**. |
| 3 | **Flow control → Iterator** | Iterate `{{2.data}}` — one bundle per alert row. |
| 4 | **Tools → Text aggregator** | Source: the iterator's bundle. Text:<br>`- {{3.alertType}}: {{3.address}} on {{3.chain}} · HF {{formatNumber(3.healthFactor; 3)}} · debt ${{formatNumber(3.totalDebtUsd; 0)}}`<br>Row separator: newline. |
| 5 | **Slack → Create a message** (or **Email**, **Telegram**, or **Webhooks → Custom webhook**) | Message:<br>`Aave V3 liquidation radar — new alerts` + newline + `{{4.text}}` + newline + `Heuristic telemetry for informational purposes only, not financial advice.` |

Swap the Actor slug for `syncedge_solutions~aave-v3-multichain-liquidation-risk-radar-premium`
if you need the 15 s snapshot delay — it costs about 4x the Standard per-event price. `chain`
accepts `base`, `ethereum` or `arbitrum`, one chain per run, so add a branch per chain.
`maxTotalChargeUsd` caps what a single run can cost.

The Actor stores the last delivered alert, so each scheduled run returns only newer alerts —
no duplicate messages and no cursor to maintain.

## When a run is slower than the HTTP module

`run-sync-get-dataset-items` holds the HTTP request open until the Actor finishes, and Make's
HTTP module gives up on slow responses (the cutoff depends on your plan and the module's
**Timeout** setting). If a call times out, raise the module's timeout first, and otherwise
switch steps 2 and 4b to the asynchronous pair:

1. `POST /v2/acts/<actor>/runs` → returns `{"data": {"id": "…", "defaultDatasetId": "…", "status": "RUNNING"}}`.
2. `GET /v2/actor-runs/{{id}}?waitForFinish=60` in a small loop until `status` is `SUCCEEDED`
   (a **Sleep** module between tries keeps it gentle).
3. `GET /v2/datasets/{{defaultDatasetId}}/items?clean=true` → the same rows, fetched after
   the fact.

Both Actors normally finish in well under a minute, so the synchronous call is the simpler
default.

## Disclaimer

Not financial advice. All values are heuristic telemetry read from public on-chain data at
run time; heuristics can be wrong and cannot prove a token is safe or sellable. Apify usage
is billed pay-per-event to your own account at the prices on each Actor's Store page.
