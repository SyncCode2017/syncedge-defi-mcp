/**
 * Apify Actor registry and MCP-argument → Actor-input translation.
 *
 * Pure: no I/O, no clock access. `server.js` owns the tool descriptions and
 * input shapes; everything that knows which Apify Actor a tool runs — and how
 * its arguments are spelled — lives here.
 */

const { keepHoneypotRow, keepScanRow, keepAaveRow, DEFAULT_MAX_ROWS } = require('./format.js')

/** Default chain for every tool: Base mainnet. */
const DEFAULT_CHAIN = 'base'

/** Thrown when the tool arguments cannot be turned into a valid Actor input. */
class ToolInputError extends Error {
    constructor(message) {
        super(message)
        this.name = 'ToolInputError'
    }
}

/** Apify Actor behind each MCP tool. */
const ACTORS = {
    check_token_honeypot: {
        slug: 'syncedge_solutions/token-honeypot-detector',
        actorId: 'FTaXL8fxmDkxxMsRf',
        storeUrl: 'https://apify.com/syncedge_solutions/token-honeypot-detector',
        price: '$0.01 per validated token',
        waitSecs: 600,
        keep: keepHoneypotRow,
        translate: honeypotInput,
    },
    scan_liquidity_pools: {
        slug: 'syncedge_solutions/liquidity-pool-scanner',
        actorId: '57spwUSwxjgCXo2rN',
        storeUrl: 'https://apify.com/syncedge_solutions/liquidity-pool-scanner',
        price: '$0.002 per pool row (filtered-out pools are free)',
        waitSecs: 600,
        keep: keepScanRow,
        translate: scannerInput,
    },
    scan_aave_liquidations: {
        slug: 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar',
        actorId: 'NYdzcCRFzHztkPlNZ',
        storeUrl: 'https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar',
        price: 'standard per-event price, snapshot delay 60 s',
        waitSecs: 600,
        keep: keepAaveRow,
        translate: aaveInput,
    },
    scan_aave_liquidations_premium: {
        slug: 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium',
        actorId: 'cXMibmxAprKAWiDoI',
        storeUrl: 'https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium',
        price: 'about 4x the standard per-event price, snapshot delay 15 s',
        waitSecs: 600,
        keep: keepAaveRow,
        translate: aaveInput,
    },
}

/**
 * Input for `token-honeypot-detector`.
 *
 * The Actor accepts either a plain `0x…` address plus `defaultChain`, or a
 * chain-prefixed reference (`base:0x…`, `robinhood:0x…`), so both are passed
 * through and `chain` only fills `defaultChain`.
 *
 * @param {object} args - MCP tool arguments
 * @returns {object} Actor input
 */
function honeypotInput(args) {
    const input = {
        token: String(args.token),
        defaultChain: args.chain || DEFAULT_CHAIN,
    }
    if (args.walletAddress) input.walletAddress = args.walletAddress
    if (args.checkSourceCode !== undefined) input.checkSourceCode = args.checkSourceCode
    if (args.burnCheckDelayMs !== undefined) input.burnCheckDelayMs = args.burnCheckDelayMs
    return input
}

/**
 * Input for `liquidity-pool-scanner`.
 *
 * `scan` mode needs a `token` or a `tokens` batch; `newPools` mode ignores
 * tokens and watches the block range (`lookbackBlocks`) on one chain.
 *
 * @param {object} args - MCP tool arguments
 * @returns {object} Actor input
 */
function scannerInput(args) {
    const mode = args.mode || 'scan'
    const chain = args.chain || DEFAULT_CHAIN
    const input = {
        mode,
        defaultChain: chain,
        maxPools: args.maxPools === undefined ? DEFAULT_MAX_ROWS : args.maxPools,
    }
    if (args.sortBy) input.sortBy = args.sortBy
    if (args.minTvlWeth !== undefined) input.minTvlWeth = args.minTvlWeth
    if (args.includeEmptyPools !== undefined) input.includeEmptyPools = args.includeEmptyPools

    if (mode === 'newPools') {
        input.chains = [chain]
        if (args.lookbackBlocks !== undefined) input.lookbackBlocks = args.lookbackBlocks
    } else {
        const tokens = Array.isArray(args.tokens) ? args.tokens.filter(Boolean) : []
        if (tokens.length > 0) input.tokens = tokens
        else if (args.token) input.token = String(args.token)
        else throw new ToolInputError('scan mode needs a `token` (0x…) or a `tokens` array — or switch to mode "newPools" to list newly created pools.')
    }
    return input
}

/**
 * Input for both Aave liquidation-risk Actors. Mode-specific arguments are
 * only forwarded for the mode that uses them.
 *
 * @param {object} args - MCP tool arguments
 * @returns {object} Actor input
 */
function aaveInput(args) {
    const mode = args.mode || 'atRisk'
    const input = {
        mode,
        chain: args.chain || DEFAULT_CHAIN,
        maxResults: args.maxResults === undefined ? DEFAULT_MAX_ROWS : args.maxResults,
    }
    if (args.maxHealthFactor !== undefined) input.maxHealthFactor = args.maxHealthFactor
    if (args.minDebtUsd !== undefined) input.minDebtUsd = args.minDebtUsd

    if (mode === 'wallets') {
        const wallets = Array.isArray(args.walletAddresses) ? args.walletAddresses.filter(Boolean) : []
        if (wallets.length === 0) throw new ToolInputError('mode "wallets" needs `walletAddresses` (an array of 0x… addresses).')
        input.walletAddresses = wallets
    }
    if (mode === 'heatmap') {
        if (args.heatmapAsset) input.heatmapAsset = args.heatmapAsset
        if (args.heatmapShocksPct && args.heatmapShocksPct.length > 0) input.heatmapShocksPct = args.heatmapShocksPct
    }
    if (mode === 'alerts') {
        if (args.alertTypes && args.alertTypes.length > 0) input.alertTypes = args.alertTypes
        if (args.alertsWindowMinutes !== undefined) input.alertsWindowMinutes = args.alertsWindowMinutes
    }
    return input
}

module.exports = {
    ACTORS,
    DEFAULT_CHAIN,
    ToolInputError,
    honeypotInput,
    scannerInput,
    aaveInput,
}
