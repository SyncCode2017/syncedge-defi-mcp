/**
 * MCP server definition: registers the DeFi tools on an `McpServer`.
 *
 * Tool handlers only translate arguments and delegate to an injected
 * `callActor`, so the same server runs against a fake runner in tests.
 */

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
const { z } = require('zod')
const { ACTORS, ToolInputError } = require('./actors.js')
const { buildToolResult, DEFAULT_MAX_ROWS } = require('./format.js')
const { ActorRunError } = require('./apify-runner.js')
const { version: PACKAGE_VERSION } = require('../package.json')

const SERVER_NAME = 'syncedge-defi-mcp'

/** Rows read from a dataset per tool call, even when the caller asks for more. */
const FETCH_CAP = 200

/** Shown to clients in the `initialize` result. */
const INSTRUCTIONS = [
    'SyncEdge DeFi tools run pay-per-event Apify Actors on the caller\'s APIFY_TOKEN account.',
    'Typical flow: call check_token_honeypot on a token before a swap, then scan_liquidity_pools to size it;',
    'call scan_aave_liquidations for Aave V3 borrower risk, and scan_aave_liquidations_premium only when',
    '15 s freshness is worth about 4x the price. Results are risk telemetry from public on-chain data,',
    'never financial advice.',
].join(' ')

/** Actor input schema for `check_token_honeypot` (zod raw shape). */
const checkTokenHoneypotInput = {
    token: z.string().min(1).describe(
        'ERC-20 contract address: 0x + 40 hex characters, optionally chain-prefixed (base:0x…, robinhood:0x…). Pass the token, not the pool.',
    ),
    chain: z.enum(['base', 'robinhood']).optional().describe('Chain to check when the token has no chain prefix. Default: base.'),
    walletAddress: z.string().optional().describe(
        'Optional wallet (0x…): the validator also reports whether the token blacklists this address. Use the wallet that will do the swap.',
    ),
    checkSourceCode: z.boolean().optional().describe(
        'Fetch verified contract source and run the static exploit analysis. Unverified contracts are BLOCKed when true (default). Set false only for a quick bytecode-only check.',
    ),
    burnCheckDelayMs: z.number().int().min(0).max(60000).optional().describe(
        'Milliseconds between the two totalSupply() samples of the burn check. 0 (default) skips it; 5000 matches a full burn test.',
    ),
}

/** Actor input schema for `scan_liquidity_pools` (zod raw shape). */
const scanLiquidityPoolsInput = {
    mode: z.enum(['scan', 'newPools']).optional().describe(
        'scan (default): every pool of the token(s) you pass. newPools: pools created within the last lookbackBlocks — no token needed.',
    ),
    token: z.string().optional().describe('Token contract address to scan (scan mode): 0x + 40 hex, optionally chain-prefixed.'),
    tokens: z.array(z.string().min(1)).optional().describe('Batch of token addresses (scan mode); overrides `token`.'),
    chain: z.enum(['base', 'robinhood']).optional().describe('Chain to scan. Default: base.'),
    minTvlWeth: z.number().min(0).optional().describe('Drop pools whose WETH-TVL estimate is below this value (in WETH, e.g. 5 = 5 WETH).'),
    sortBy: z.enum(['tvl', 'liquidity', 'price', 'created', 'none']).optional().describe('Row order before the maxPools cap. Default: tvl.'),
    maxPools: z.number().int().min(0).max(200).optional().describe(
        'Maximum pool rows returned. Default 20. Every returned row costs $0.002; filtered-out pools are free. 0 = the Actor cap of 200 rows.',
    ),
    includeEmptyPools: z.boolean().optional().describe('Include pools with zero liquidity. Default: false.'),
    lookbackBlocks: z.number().int().min(1).optional().describe(
        'newPools mode only: how many blocks before the chain head to scan for PoolCreated / Initialize events. A few hundred is typical; very large values are slow.',
    ),
}

/** Actor input schema shared by both Aave liquidation-risk tools (zod raw shape). */
const scanAaveLiquidationsInput = {
    mode: z.enum(['atRisk', 'wallets', 'heatmap', 'summary', 'export', 'alerts']).optional().describe(
        'atRisk (default): borrower positions sorted by health factor ascending. wallets: health of specific addresses. heatmap: liquidatable debt under price shocks to one asset. summary: watchlist totals and HF-band counts. alerts: threshold-crossing alerts since the last run. export: paginated watchlist export when enabled.',
    ),
    chain: z.enum(['base', 'ethereum', 'arbitrum']).optional().describe('Chain to query (one per call). Default: base.'),
    maxHealthFactor: z.number().min(1).max(3).optional().describe('atRisk mode: upper health-factor bound, inclusive. Default: 1.25.'),
    minDebtUsd: z.number().min(0).optional().describe('atRisk mode: only positions with total debt >= this many USD.'),
    maxResults: z.number().int().min(1).max(5000).optional().describe(
        'Upper bound on returned rows (atRisk / wallets / export). Default: 20. Each pushed position is billed per event, so this also caps the cost.',
    ),
    walletAddresses: z.array(z.string().min(1)).optional().describe(
        'wallets mode: EVM addresses to look up (max 500). Wallets missing from the watchlist snapshot come back as not found and are not charged.',
    ),
    heatmapAsset: z.string().optional().describe(
        'heatmap mode: asset symbol to shock, matched case-insensitively against the Aave V3 reserves of the selected chain (e.g. WETH, USDC, cbBTC, cbETH, wstETH, weETH, WBTC). Other prices stay constant.',
    ),
    heatmapShocksPct: z.array(z.number().min(-50).max(0)).optional().describe(
        'heatmap mode: price-shock percentages applied to heatmapAsset, each between -50 and 0 (e.g. -10 = a 10% drop). Default: [-2, -5, -10, -15, -20].',
    ),
    alertTypes: z.array(z.enum(['hf_below_threshold', 'became_liquidatable', 'entered_watchlist'])).optional().describe(
        'alerts mode: filter by alert type. Empty = all types.',
    ),
    alertsWindowMinutes: z.number().int().min(1).max(60).optional().describe(
        'alerts mode: how far back the first run looks when no cursor is stored (1-60). Later scheduled runs resume from the cursor.',
    ),
}

/**
 * Turns any failure into one actionable sentence for the model or the user.
 *
 * @param {unknown} error
 * @returns {string}
 */
const toToolErrorMessage = (error) => {
    if (error instanceof ToolInputError) return `Invalid arguments: ${error.message}`

    if (error instanceof ActorRunError) {
        const runUrl = error.runId ? ` Run details: https://console.apify.com/actors/runs/${error.runId}` : ''
        return `The Apify Actor run did not succeed (${error.status}).${runUrl}`
    }

    const statusCode = error == null ? undefined : error.statusCode
    const type = error == null ? undefined : error.type

    if (statusCode === 401 || type === 'token-not-valid') {
        return 'Apify rejected APIFY_TOKEN (401). Create a token at https://console.apify.com/settings/integrations and set it as APIFY_TOKEN in this MCP server\'s env.'
    }
    if (statusCode === 403) {
        return `Apify denied access (403${type ? ` ${type}` : ''}). The token may lack permission to run this Actor, or the Actor is not public.`
    }
    if (statusCode === 404) {
        return `Apify returned 404${type ? ` (${type})` : ''}: the Actor was not found. Make sure the syncedge_solutions Actor is published and the slug is unchanged.`
    }
    if (statusCode === 429) return 'Apify rate limit hit (429). Wait a moment and retry the tool call.'
    if (type === 'invalid-input') {
        return `Apify rejected the Actor input${error.message ? `: ${error.message}` : '.'} Check the argument values and limits.`
    }

    const message = error && error.message ? error.message : String(error)
    return `Apify call failed${statusCode ? ` (HTTP ${statusCode})` : ''}: ${message}`
}

/**
 * Number of dataset rows a tool call may read. Maps `maxResults` (Aave) and
 * `maxPools` (scanner) onto one cap; 0 means "Actor default" (200 rows).
 *
 * @param {object} args - validated MCP tool arguments
 * @returns {number}
 */
const rowLimit = (args) => {
    const requested = args.maxResults !== undefined ? args.maxResults : args.maxPools
    if (requested === undefined) return DEFAULT_MAX_ROWS
    if (requested < 1) return FETCH_CAP
    return Math.min(requested, FETCH_CAP)
}

/**
 * Runs one tool call: translate arguments, run the Actor, shape the result.
 * Never throws — failures come back as `isError: true` for the model to read.
 *
 * @param {object} args
 * @param {string} args.tool - MCP tool name
 * @param {object} args.actor - entry of `ACTORS`
 * @param {object} args.args - validated MCP tool arguments
 * @param {Function} args.callActor - runner from `createRunner()`
 * @returns {Promise<{ content: Array<{ type: string, text: string }>, structuredContent?: object, isError?: boolean }>}
 */
const runTool = async ({ tool, actor, args, callActor }) => {
    try {
        const input = actor.translate(args)
        const outcome = await callActor({
            slug: actor.slug,
            input,
            waitSecs: actor.waitSecs,
            limit: rowLimit(args),
        })
        const { text, structuredContent } = buildToolResult({
            tool,
            actor: actor.slug,
            runId: outcome.runId,
            status: outcome.status,
            items: outcome.items,
            totalItems: outcome.totalItems,
            summary: outcome.summary,
            keep: actor.keep,
        })
        return { content: [{ type: 'text', text }], structuredContent }
    } catch (error) {
        return { isError: true, content: [{ type: 'text', text: toToolErrorMessage(error) }] }
    }
}

/**
 * Tool catalogue: name → title, description and input shape. The description
 * is the model's only manual, so it states what the tool returns, when to call
 * it, the price and the "not financial advice" limit.
 */
const TOOL_DEFINITIONS = [
    {
        name: 'check_token_honeypot',
        title: 'Check token honeypot / ERC-20 safety (Base, Robinhood)',
        inputSchema: checkTokenHoneypotInput,
        description: [
            'Pre-swap safety gate for an ERC-20 token on Base or Robinhood DEXes (Uniswap V2/V3/V4, Aerodrome V2/Slipstream, PancakeSwap).',
            'Runs static contract analysis plus live on-chain reads (transfer logic, fee-on-transfer, burn mechanics, blacklist, pause, upgradeability/proxy, wallet blacklist) and returns a compact verdict row:',
            '`safe` (boolean), `recommendation` (SAFE | MONITOR | BLOCK | INVALID_INPUT), `riskScore` 0-100, `warnings`, `errors`, a per-check table and the primary pool.',
            'Call it BEFORE recommending, simulating or signing any swap; when a user asks "is this token a honeypot / rug pull / can I sell it"; or before adding a token to a watchlist or trading bot.',
            'The verdict is heuristic telemetry from public data — never financial advice, and it cannot prove a token is sellable.',
            'Apify cost: $0.01 per validated token, pay-per-event on the caller\'s APIFY_TOKEN account.',
        ].join(' '),
    },
    {
        name: 'scan_liquidity_pools',
        title: 'Scan DEX liquidity depth / new pools (Base, Robinhood)',
        inputSchema: scanLiquidityPoolsInput,
        description: [
            'Liquidity-depth telemetry for tokens on Base or Robinhood (Uniswap V2/V3/V4, Aerodrome V2/Slipstream, PancakeSwap).',
            'mode=scan enumerates every pool of a token (or token batch) and returns per-pool TVL in WETH, price, liquidity, fee tier and hooks;',
            'mode=newPools reads PoolCreated / Initialize events over the last lookbackBlocks and lists newly created pools without needing a token.',
            'Call it before sizing a swap or LP position (depth and slippage), to check whether a token really has liquidity, or to find new pools worth monitoring.',
            'Values are a snapshot at run time and can change with the next block.',
            'Apify cost: $0.002 per returned pool row (pools filtered out by minTvlWeth / includeEmptyPools / maxPools are free).',
        ].join(' '),
    },
    {
        name: 'scan_aave_liquidations',
        title: 'Aave V3 liquidation-risk snapshot (Base, Ethereum, Arbitrum; 60 s delay)',
        inputSchema: scanAaveLiquidationsInput,
        description: [
            'Delayed, sanitized Aave V3 liquidation-risk snapshot for one chain per call (Base, Ethereum or Arbitrum), refreshed every 60 s on the Standard edition.',
            'Returns compact rows: mode=atRisk lists borrower positions sorted by health factor (address, healthFactor, riskBand, collateral and debt USD); wallets looks up specific addresses;',
            'heatmap gives liquidatable debt under price shocks to one asset; summary gives watchlist totals and HF-band counts; alerts gives threshold-crossing alerts since the last run; export pages through the watchlist.',
            'Call it to screen Aave V3 borrowers, check whether a wallet is close to liquidation, size liquidation cascades under a price shock, or watch positions over time.',
            'Use the scan_aave_liquidations_premium tool only when 15 s freshness is worth about 4x the price.',
            'Telemetry from public data — not financial advice. Apify cost: Standard per-event price on the caller\'s APIFY_TOKEN account.',
        ].join(' '),
    },
    {
        name: 'scan_aave_liquidations_premium',
        title: 'Aave V3 liquidation-risk snapshot — premium (15 s delay)',
        inputSchema: scanAaveLiquidationsInput,
        description: [
            'Same modes and rows as scan_aave_liquidations, but the Aave V3 snapshot is refreshed every 15 s instead of 60 s.',
            'Choose it ONLY when latency matters: live liquidation alerting, bots reacting to health-factor moves, or time-sensitive risk decisions.',
            'Apify bills about 4x the Standard per-event price to the caller\'s APIFY_TOKEN account.',
            'For dashboards, research, backfills and periodic checks use scan_aave_liquidations instead.',
            'Telemetry from public data — not financial advice.',
        ].join(' '),
    },
]

/**
 * Creates the MCP server with all DeFi tools registered.
 *
 * @param {object} options
 * @param {Function} options.callActor - runner from `createRunner()`
 * @param {string} [options.version] - server version reported to clients
 * @returns {McpServer}
 */
const createServer = ({ callActor, version = PACKAGE_VERSION } = {}) => {
    if (typeof callActor !== 'function') throw new Error('createServer: a callActor runner is required')

    const server = new McpServer(
        { name: SERVER_NAME, version },
        { instructions: INSTRUCTIONS },
    )

    for (const tool of TOOL_DEFINITIONS) {
        const actor = ACTORS[tool.name]
        if (!actor) throw new Error(`createServer: no Actor registered for tool ${tool.name}`)

        server.registerTool(tool.name, {
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {
                title: tool.title,
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        }, async (args) => runTool({ tool: tool.name, actor, args: args || {}, callActor }))
    }

    return server
}

module.exports = {
    SERVER_NAME,
    SERVER_VERSION: PACKAGE_VERSION,
    INSTRUCTIONS,
    TOOL_DEFINITIONS,
    toToolErrorMessage,
    runTool,
    createServer,
}
