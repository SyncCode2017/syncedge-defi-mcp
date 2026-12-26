# n8n blueprints

Two importable n8n workflows that call the SyncEdge DeFi Apify Actors over the plain Apify
REST API — no MCP client required.

| File | Trigger | What it does |
| --- | --- | --- |
| [`token-honeypot-gate.json`](token-honeypot-gate.json) | Webhook (`POST /webhook/token-honeypot-gate`) | Checks a token with `token-honeypot-detector`, then scans pool depth with `liquidity-pool-scanner`, and answers `SAFE` / `MONITOR` / `BLOCK` as JSON — a gate for any trading bot or form |
| [`aave-liquidation-risk-radar.json`](aave-liquidation-risk-radar.json) | Schedule (every 5 minutes) | Pulls new Aave V3 alerts (`mode=alerts`) from the liquidation-risk Actor and posts one message per run to a Slack- or Discord-style webhook |

## 1. Import

n8n → **Workflows → ⋯ → Import from File…** (or paste the JSON into the canvas with
`Ctrl/Cmd + V`). The workflows import **inactive** so nothing runs until you turn it on.

## 2. Create the "Apify token" credential

Both blueprints use the generic **Header Auth** credential type, so the token never sits in
the workflow JSON:

1. n8n → **Credentials → Add credential → Header Auth**.
2. **Name:** `Apify token`.
3. **Header Name:** `Authorization`
4. **Header Value:** `Bearer <your APIFY_TOKEN>` — create one at
   [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations).
5. Save, then open each workflow and pick that credential on the `Apify …` HTTP Request nodes
   (the imported placeholders say "credential not found" until you do).

## 3. Configure

### `token-honeypot-gate.json`

Nothing to edit — the webhook path is `token-honeypot-gate`. Call it with:

```bash
curl -s -X POST https://<your-n8n-host>/webhook/token-honeypot-gate \
  -H 'Content-Type: application/json' \
  -d '{"token": "base:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "minTvlWeth": 1}'
```

Body fields: `token` (or `address`), optional `chain` (`base` default, or `robinhood`),
optional `walletAddress` (adds a blacklist check for that wallet) and optional `minTvlWeth`
(default `1`). The response is a single JSON object:

```json
{
  "allowed": true,
  "verdict": "SAFE",
  "token": { "address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "chain": "base", "symbol": "USDC" },
  "honeypot": { "safe": true, "recommendation": "SAFE", "riskScore": 0, "warnings": [], "errors": [] },
  "liquidity": { "poolCount": 2, "bestTvlWeth": 1024.8, "minTvlWeth": 1, "bestPool": { "dex": "uniswapV3", "poolAddress": "0x…", "tvlWethEstimate": 1024.8 } },
  "reasons": ["honeypot verdict is SAFE (safe=true)", "deepest pool holds about 1024.8 WETH of TVL"],
  "disclaimer": "Heuristic telemetry from public on-chain data, snapshotted at run time. Not financial advice."
}
```

Trade only on `"allowed": true`, and read `verdict` for the reason: `BLOCK` skips the pool
scan (one $0.01 validation), `MONITOR` means the token passed the contract checks but the
deepest pool is below `minTvlWeth`. A body without `token`/`address` gets HTTP 400 and
`"verdict": "INVALID_INPUT"`.

### `aave-liquidation-risk-radar.json`

Open the **Config** node and set:

| Field | Meaning |
| --- | --- |
| `actor` | `syncedge_solutions~aave-v3-multichain-liquidation-risk-radar` (60 s snapshot delay). Swap in the `premiumActor` value for the 15 s edition at roughly 4x the per-event price. |
| `chain` | `base` (default), `ethereum` or `arbitrum` — one chain per run. |
| `maxResults` | Rows requested per run; also caps the billed at-risk-position events. Default `20`. |
| `maxChargeUsd` | Sent as `maxTotalChargeUsd`, a hard ceiling on the run's charge. Default `0.5`. |
| `notifyFormat` | `slack` (`{"text": …}`) or `discord` (`{"content": …}`). |
| `notifyWebhookUrl` | Your incoming webhook URL. The placeholder `https://hooks.slack.com/services/REPLACE/REPLACE/REPLACE` must be replaced before activating. |

The Actor remembers the last delivered alert, so a scheduled `mode=alerts` run only returns
alerts newer than the previous one — you get new crossings, not repeats.

## 4. Cost and limits

- Honeypot gate: `$0.01` per validated token + `$0.002` per returned pool row (the blueprint
  asks for at most 5 rows), so at most **$0.02** per call.
- Aave radar: the Standard edition's per-event price per emitted row, capped by
  `maxChargeUsd`. `alerts` mode usually returns few rows, and an empty run is cheap.
- Both blueprints call `run-sync-get-dataset-items`, which the Apify API answers within 300
  seconds. If you raise `maxResults` a lot, keep an eye on the n8n execution timeout.

## 5. Nodes used

| Node | Type | Version |
| --- | --- | --- |
| Schedule Trigger | `n8n-nodes-base.scheduleTrigger` | 1.2 |
| Webhook | `n8n-nodes-base.webhook` | 2 |
| Set | `n8n-nodes-base.set` | 3.4 |
| HTTP Request | `n8n-nodes-base.httpRequest` | 4.2 |
| Filter | `n8n-nodes-base.filter` | 2.2 |
| If | `n8n-nodes-base.if` | 2.2 |
| Code | `n8n-nodes-base.code` | 2 |
| Respond to Webhook | `n8n-nodes-base.respondToWebhook` | 1.4 |

Everything else is plain JavaScript inside Code nodes, so the blueprints stay readable and
you can point them at any other SyncEdge Actor by changing the `acts/…` slug.

Not financial advice: the verdicts are heuristic telemetry from public on-chain data.
