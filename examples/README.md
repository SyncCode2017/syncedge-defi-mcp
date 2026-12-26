# Examples

Drop-in examples that put the same tools in front of a real workflow — an agent, a
no-code automation, or a webhook API. Every example calls the public Apify Actors the
MCP server uses, so verdicts and prices match the tools described in the
[main README](../README.md).

| Example | What it shows | Needs |
| --- | --- | --- |
| [`langchain_pre_swap_guard.py`](langchain_pre_swap_guard.py) | A pre-swap safety gate as three LangChain tools (`pre_swap_guard`, `check_token_honeypot`, `scan_liquidity_pools`), plus a CLI with an offline `--dry-run` mode | Python 3.9+, `apify-client`, `langchain-core`, `APIFY_TOKEN` |
| [`n8n/token-honeypot-gate.json`](n8n/token-honeypot-gate.json) | A webhook API that answers `SAFE` / `MONITOR` / `BLOCK` for a token before a trade | n8n, an "Apify token" Header Auth credential |
| [`n8n/aave-liquidation-risk-radar.json`](n8n/aave-liquidation-risk-radar.json) | A 5-minute schedule that pushes new Aave V3 liquidation alerts to Slack or Discord | n8n, an "Apify token" credential, a chat webhook URL |
| [`n8n/README.md`](n8n/README.md) | Import steps, credential setup, tuning and expected cost for both blueprints | — |
| [`make/README.md`](make/README.md) | The same two scenarios, built module by module in Make.com | Make account, `APIFY_TOKEN` |

## Common setup

1. **Token.** Create one at
   [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations).
   Never commit it: the n8n blueprints expect it in a credential, the Python script reads
   `APIFY_TOKEN` from the environment, and the Make recipes take it as a header.
2. **Actors.** `syncedge_solutions/token-honeypot-detector` (Actor id `FTaXL8fxmDkxxMsRf`) and
   `syncedge_solutions/liquidity-pool-scanner` (Actor id `57spwUSwxjgCXo2rN`) for the gate;
   `syncedge_solutions/aave-v3-multichain-liquidation-risk-radar` (`NYdzcCRFzHztkPlNZ`) or its
   `…-premium` twin (`cXMibmxAprKAWiDoI`) for the Aave radar.
3. **Cost** is pay-per-event on your own Apify account: **$0.01** per validated token,
   **$0.002** per returned pool row, and the Aave per-event price of the edition you pick
   (Premium is about 4x Standard). A gate call is therefore about $0.01–$0.02.

## The verdict rule

The Python guard and both n8n blueprints apply the same three-step rule, so a token gets
the same answer everywhere:

1. `recommendation` is `BLOCK` / `INVALID_INPUT`, or `safe` is not `true` → **`BLOCK`** (avoid).
   The liquidity scan is skipped, so a blocked token costs one validation ($0.01).
2. Otherwise scan the pools. No pool with readable TVL, or the deepest pool below the
   threshold (1 WETH by default) → **`MONITOR`** (review).
3. Otherwise → **`SAFE`** (proceed).

## Offline check

The Python verdict logic has no third-party imports, so you can run it without a token:

```bash
python3 langchain_pre_swap_guard.py --dry-run safe
python3 langchain_pre_swap_guard.py --dry-run thin --json
python3 langchain_pre_swap_guard.py --dry-run blocked --fail-on-block
```

## Disclaimer

Not financial advice. Every example returns heuristic telemetry derived from public
on-chain data at run time; a passing check cannot prove that a token is sellable.
