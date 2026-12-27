# Syncedge DeFi MCP

> - **What it does:** exposes four DeFi risk tools — ERC-20 honeypot checks (pre-swap safety gate), DEX liquidity-depth scans and Aave V3 liquidation-risk snapshots — as native Model Context Protocol tools, backed by pay-per-event Apify Actors.
> - **When to invoke it:** wire it into Claude Desktop, Cursor or any MCP client when an agent has to decide whether a token is safe to swap, how deep its liquidity is, or how close Aave V3 borrowers are to liquidation.

A small stdio MCP server: plain Node.js (>= 20), two runtime dependencies (`@modelcontextprotocol/sdk`, `apify-client`) and one required secret — your `APIFY_TOKEN`. Every tool call runs a published Apify Actor on your Apify account and returns compact JSON, capped so one call cannot flood a model's context window. Output always goes to stdout as MCP JSON; logs go to stderr.

[![Syncedge DeFi Risk Tools MCP server](https://mcprush.com/badge/syncedge-defi-risk-tools-mcp/card.svg)](https://mcprush.com/to/syncedge-defi-risk-tools-mcp?ref=badge)

[![Syncedge DeFi Risk Tools MCP server](https://mcprush.com/badge/syncedge-defi-risk-tools-mcp/card.svg)](https://mcprush.com/to/syncedge-defi-risk-tools-mcp?ref=badge)

## Tools

| MCP tool                         | What it returns                                                                                                                          | Chains                   | Apify price (pay-per-event)      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------- |
| `check_token_honeypot`           | Token verdict: `safe`, `recommendation` (SAFE / MONITOR / BLOCK / INVALID_INPUT), `riskScore`, `warnings`, per-check table, primary pool | Base, Robinhood          | **$0.01** per validated token    |
| `scan_liquidity_pools`           | Pool rows: TVL in WETH, price, liquidity, fee tier, hooks (`mode=scan`), or newly created pools (`mode=newPools`)                        | Base, Robinhood          | **$0.002** per returned pool row |
| `scan_aave_liquidations`         | Aave V3 rows: at-risk positions, wallet health, liquidation heatmap, market summary, alerts — 60 s snapshot delay                        | Base, Ethereum, Arbitrum | standard per-event price         |
| `scan_aave_liquidations_premium` | Same rows and modes, 15 s snapshot delay                                                                                                 | Base, Ethereum, Arbitrum | about **4x** the standard price  |

All four tools map 1:1 onto public Apify Actors under the
[`syncedge_solutions`](https://apify.com/syncedge_solutions) publisher. Row caps
(`maxPools`, `maxResults`) are enforced before the Actor is charged, so they cap both the
response size and the bill.

## Quickstart

1. Create an Apify token: [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations).
2. Add the server to your MCP client (three keys per server: `command`, `args`, `env`).
3. Restart the client and ask: *"check whether this Base token is a honeypot: 0x…"* — the agent calls `check_token_honeypot`.

### Claude Desktop

`claude_desktop_config.json` — macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`:

```json
{
  "mcpServers": {
    "syncedge-defi": {
      "command": "npx",
      "args": ["-y", "syncedge-defi-mcp"],
      "env": { "APIFY_TOKEN": "<your-apify-token>" }
    }
  }
}
```

### Cursor

`.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "syncedge-defi": {
      "command": "npx",
      "args": ["-y", "syncedge-defi-mcp"],
      "env": { "APIFY_TOKEN": "<your-apify-token>" }
    }
  }
}
```

Prefer a local install? `npm install -g syncedge-defi-mcp` and use
`"command": "syncedge-defi-mcp"` (no `args`). Any other MCP client works the same way —
the server speaks stdio JSON-RPC and reads only `APIFY_TOKEN` (optionally `APIFY_BASE_URL`).

## Example

```
check_token_honeypot({ "token": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "chain": "base" })
```

```json
{
  "tool": "check_token_honeypot",
  "actor": "syncedge_solutions/token-honeypot-detector",
  "runId": "AbC123xyz",
  "status": "SUCCEEDED",
  "totalItems": 1,
  "returnedItems": 1,
  "summary": {
    "mode": "single",
    "defaultChain": "base",
    "processed": 1,
    "results": { "safe": 1, "monitor": 0, "caution": 0, "block": 0, "invalid": 0 },
    "poolsFound": 3,
    "chargedEvents": 1
  },
  "items": [
    {
      "chain": "base",
      "tokenAddress": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      "symbol": "USDC",
      "decimals": 6,
      "safe": true,
      "recommendation": "SAFE",
      "riskScore": 0,
      "warnings": [],
      "errors": [],
      "checks": [{ "id": "honeypot", "status": "pass", "detail": "Transfer simulation succeeded" }],
      "primaryPool": { "dex": "uniswapV3", "poolAddress": "0x…", "quoteSymbol": "WETH", "fee": 500 },
      "poolCount": 3,
      "validatedAt": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

The text content of every tool result is the same JSON, compact, on one line;
`structuredContent` carries the identical object for clients that consume it
directly. `runId` links the call to the run in the Apify Console for billing and
debugging. `summary` is the Actor's own `SUMMARY` record (the example above is
abridged — the real record also carries `runId`, timings and warnings; its keys
differ per Actor).

### Output limits

- Default row cap: **20 rows** per call (`maxPools`, `maxResults` change it; reads are
  capped at 200 rows regardless).
- Payload cap: **48,000 characters** of JSON per result. Rows are dropped from the end
  first, then `summary`, until the payload fits.
- Whenever rows were dropped, the result carries `"truncated": true` and a `note`
  explaining what to narrow — so the model knows it is not looking at everything.
- Collections that would be huge per row (`pools`, `reserves`, `sqrtPriceX96`, raw
  liquidity) are removed or shortened field by field; see `src/format.js`.

## Tool reference

### `check_token_honeypot`

Runs [`token-honeypot-detector`](https://apify.com/syncedge_solutions/token-honeypot-detector).

| Argument           | Type                  | Notes                                                                                                                 |
| ------------------ | --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `token`            | string, **required**  | ERC-20 address (`0x` + 40 hex), optionally chain-prefixed: `base:0x…`, `robinhood:0x…`. Pass the token, not the pool. |
| `chain`            | `base` \| `robinhood` | Chain used when the token has no prefix. Default `base`.                                                              |
| `walletAddress`    | string                | Wallet that will swap; the validator also reports whether the token blacklists it.                                    |
| `checkSourceCode`  | boolean               | Static analysis of the verified source; unverified contracts are BLOCKed when `true` (default).                       |
| `burnCheckDelayMs` | integer 0–60000       | Delay between two `totalSupply()` samples. `0` (default) skips the burn check, `5000` runs it fully.                  |

### `scan_liquidity_pools`

Runs [`liquidity-pool-scanner`](https://apify.com/syncedge_solutions/liquidity-pool-scanner).

| Argument            | Type                                                   | Notes                                                                                                                            |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `mode`              | `scan` \| `newPools`                                   | `scan` (default) enumerates pools of `token` / `tokens`; `newPools` reads `PoolCreated` / `Initialize` events — no token needed. |
| `token`             | string                                                 | Token to scan (`scan` mode).                                                                                                     |
| `tokens`            | string[]                                               | Batch of tokens (`scan` mode); overrides `token`.                                                                                |
| `chain`             | `base` \| `robinhood`                                  | Chain to scan. Default `base`.                                                                                                   |
| `minTvlWeth`        | number ≥ 0                                             | Drop pools below this WETH-TVL estimate (filtered pools are free).                                                               |
| `sortBy`            | `tvl` \| `liquidity` \| `price` \| `created` \| `none` | Ordering before the `maxPools` cap.                                                                                              |
| `maxPools`          | integer 0–200                                          | Rows returned, default 20; each returned row costs $0.002. `0` = Actor cap of 200.                                               |
| `includeEmptyPools` | boolean                                                | Keep pools with zero liquidity. Default `false`.                                                                                 |
| `lookbackBlocks`    | integer ≥ 1                                            | `newPools` only: blocks before the head to scan. A few hundred is typical.                                                       |

### `scan_aave_liquidations` / `scan_aave_liquidations_premium`

Run [`aave-v3-multichain-liquidation-risk-radar`](https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar)
(60 s delay) and [`…-premium`](https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium)
(15 s delay, ~4x price) — same arguments, same rows.

| Argument              | Type                                                                    | Notes                                                                                 |
| --------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `mode`                | `atRisk` \| `wallets` \| `heatmap` \| `summary` \| `export` \| `alerts` | Default `atRisk` (positions sorted by health factor).                                 |
| `chain`               | `base` \| `ethereum` \| `arbitrum`                                      | One chain per call. Default `base`.                                                   |
| `maxHealthFactor`     | number                                                                  | `atRisk` upper bound, inclusive. Default 1.25.                                        |
| `minDebtUsd`          | number                                                                  | `atRisk` minimum total debt in USD.                                                   |
| `maxResults`          | integer 1–5000                                                          | Rows returned (default 20); also caps billed at-risk-position events.                 |
| `walletAddresses`     | string[]                                                                | `wallets` mode: addresses to look up (max 500). Needed when `mode=wallets`.           |
| `heatmapAsset`        | string                                                                  | `heatmap` mode: reserve symbol to shock (WETH, USDC, cbBTC, cbETH, wstETH, weETH, …). |
| `heatmapShocksPct`    | number[]                                                                | `heatmap` mode: shocks between −50 and 0, e.g. `[-5, -10]`.                           |
| `alertTypes`          | string[]                                                                | `alerts` mode: `hf_below_threshold`, `became_liquidatable`, `entered_watchlist`.      |
| `alertsWindowMinutes` | integer 1–60                                                            | `alerts` mode: first-run lookback when no cursor is stored.                           |

## For AI Agents — System Prompt Snippet

Paste this into your agent's system prompt (or custom instructions) so it reaches
for the tools instead of guessing:

```text
## SyncEdge DeFi risk tools (MCP server: syncedge-defi)

You have four DeFi risk tools. Use them instead of guessing.

1. SAFETY GATE: always invoke `check_token_honeypot` with the token address (and the
   wallet that will swap, when known) BEFORE you recommend, simulate or sign any DEX
   swap, and whenever a user asks whether a token is a honeypot, rug pull or safe to
   buy. If `recommendation` is `BLOCK` or `safe` is false, do not propose the trade and
   quote the `warnings` instead.
2. DEPTH: when trade size or slippage matters, invoke `scan_liquidity_pools`
   (mode `scan`) and cite `tvlWethEstimate`, `quoteSymbol` and the pool address.
3. LENDING RISK: for Aave V3 borrower risk invoke `scan_aave_liquidations` (60 s
   snapshot: mode `atRisk`, `wallets`, `heatmap`, `summary` or `alerts`). Use
   `scan_aave_liquidations_premium` only when the user needs <15 s freshness and
   accepts the ~4x price.
4. HONEST RESULTS: every result is JSON with `items`, `totalItems`, `returnedItems`
   and `truncated`. When `truncated` is true, say so and narrow the query rather than
   implying the list is complete. When a call returns `isError`, report the message.
5. LIMITS: these tools return heuristic telemetry from public on-chain data at
   snapshot time. Never present it as financial advice, and never claim a token is
   safe or sellable — only that the checks passed when scanned.
```

## Examples

Ready-to-run integrations that call the same Actors outside an MCP client. Every one of them
is exercised by `npm test`.

| Example                                                                                          | What it shows                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`examples/langchain_pre_swap_guard.py`](examples/langchain_pre_swap_guard.py)                   | A pre-swap safety gate as three LangChain tools (`pre_swap_guard`, `check_token_honeypot`, `scan_liquidity_pools`) plus a CLI with an offline `--dry-run` mode |
| [`examples/n8n/token-honeypot-gate.json`](examples/n8n/token-honeypot-gate.json)                 | An n8n webhook API that answers `SAFE` / `MONITOR` / `BLOCK` for a token before a trade                                                                        |
| [`examples/n8n/aave-liquidation-risk-radar.json`](examples/n8n/aave-liquidation-risk-radar.json) | An n8n schedule that pushes new Aave V3 liquidation alerts to Slack or Discord                                                                                 |
| [`examples/n8n/README.md`](examples/n8n/README.md)                                               | Import steps, the `Apify token` Header Auth credential, tuning and expected cost                                                                               |
| [`examples/make/README.md`](examples/make/README.md)                                             | The same two scenarios, built module by module in Make.com                                                                                                     |
| [`examples/README.md`](examples/README.md)                                                       | Shared setup, the verdict rule and the offline check                                                                                                           |

```bash
# offline: scores bundled Actor rows, needs no token and no network
python3 examples/langchain_pre_swap_guard.py --dry-run safe

# live: honeypot check + liquidity scan -> one SAFE / MONITOR / BLOCK verdict
export APIFY_TOKEN=...
python3 examples/langchain_pre_swap_guard.py --token base:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
```

A gate call costs about $0.01–$0.02 ($0.01 per validated token + $0.002 per returned pool
row), and a `BLOCK` verdict skips the pool scan.

## Security & limits

- **One secret.** The server reads `APIFY_TOKEN` (and optionally `APIFY_BASE_URL`) from
  the environment and nothing else. Never pass private keys or seed phrases to a tool —
  none of the tools need them.
- **No storage, no telemetry.** Inputs are forwarded to Apify, results come back to your
  MCP client; the server keeps nothing and writes nothing to disk.
- **Clean stdout.** stdout carries MCP JSON-RPC only. Diagnostics go to stderr, and
  Apify run logs are disabled (`log: null`) so they can never corrupt the stream.
- **Read-only.** Every tool is annotated `readOnlyHint: true`; the Actors only read
  public on-chain data and never sign transactions.
- **Bounded cost and size.** Row caps and the 48k payload cap apply before output is
  returned; every result carries the `runId` for auditing in the Apify Console.
- **Safe errors.** Failures return an `isError` result with an actionable sentence
  (missing token, 401/403/404/429, failed run with its run link) — never a raw stack
  trace.

## Development

```bash
git clone https://github.com/SyncCode2017/syncedge-defi-mcp.git
cd syncedge-defi-mcp
npm install
npm test                            # unit + MCP integration tests, no network needed
APIFY_TOKEN=... node src/index.js   # run the server on stdio
```

| Path                  | Purpose                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------- |
| `src/index.js`        | stdio entry point: validates `APIFY_TOKEN`, connects the transport.                             |
| `src/server.js`       | `McpServer`, tool descriptions, zod input shapes, error mapping.                                |
| `src/actors.js`       | Actor registry (slugs, IDs, prices) and MCP → Actor input translation.                          |
| `src/apify-runner.js` | `apify-client` wrapper: run, wait, read dataset rows + `SUMMARY`.                               |
| `src/format.js`       | Per-Actor row shaping and the payload cap.                                                      |
| `test/`               | `node:test` suites: format, runner, tools over `InMemoryTransport`, manifest and secret checks. |
| `server.json`         | Official MCP registry manifest.                                                                 |
| `llms.txt`            | Machine-readable index of the tools and Actors.                                                 |

## Disclaimer

Not financial advice. All data comes from public on-chain sources via Apify Actors and
is snapshotted at call time; heuristics can be wrong and cannot prove that a token is
safe or sellable. Apify usage is billed to your own account at the pay-per-event prices
of each Actor.

## License

MIT © SyncEdge — see [LICENSE](LICENSE).
