/**
 * Shrinks Actor output into compact, model-friendly tool results.
 *
 * Pure: no I/O, no clock access. The Apify Actors emit rich dataset rows and a
 * `SUMMARY` record; a model only needs the verdict fields, so every row is
 * whitelisted and the whole payload is capped so one tool call cannot blow up
 * a context window.
 */

/** Rows returned to the model unless the caller asks for fewer. */
const DEFAULT_MAX_ROWS = 20

/** Hard ceiling for the JSON text returned as `content[0].text`. */
const MAX_TEXT_CHARS = 48000

/** Maximum length of a single check `detail` string. */
const MAX_DETAIL_CHARS = 240

/** Whitelisted keys of a `liquidity-pool-scanner` row (drops raw tick/reserve arrays). */
const SCANNER_FIELDS = [
    'chain',
    'dex',
    'poolType',
    'poolAddress',
    'poolId',
    'tokenAddress',
    'tokenSymbol',
    'tokenName',
    'quoteSymbol',
    'fee',
    'tickSpacing',
    'stable',
    'priceQuotePerToken',
    'priceWeth',
    'liquidityWeth',
    'tvlWethEstimate',
    'createdAtBlock',
    'transactionHash',
    'discoveredVia',
    'recommendation',
    'error',
    'uncharged',
    'scannedAt',
]

/** Whitelisted keys of an Aave liquidation-risk row (all modes share one flat shape). */
const AAVE_FIELDS = [
    'mode',
    'chain',
    'address',
    'healthFactor',
    'riskBand',
    'totalCollateralUsd',
    'totalDebtUsd',
    'ltvPct',
    'collateral',
    'debt',
    'asset',
    'shockPct',
    'liquidatableDebtUsd',
    'newlyLiquidatableDebtUsd',
    'liquidatableBorrowers',
    'newlyLiquidatableBorrowers',
    'borrowersWithDebt',
    'bands',
    'coverage',
    'alertType',
    'threshold',
    'previousHealthFactor',
    'previousRiskBand',
    'dataAsOf',
    'ageSeconds',
    'error',
    'uncharged',
]

const truncate = (value, max) => {
    if (typeof value !== 'string' || value.length <= max) return value
    return `${value.slice(0, max - 1)}…`
}

const pick = (source, fields) => {
    const out = {}
    for (const field of fields) {
        if (source[field] !== undefined) out[field] = source[field]
    }
    return out
}

const keepPoolSummary = (pool) => (pool == null ? null : pick(pool, [
    'dex',
    'poolType',
    'pairId',
    'poolAddress',
    'quoteSymbol',
    'fee',
    'tickSpacing',
    'hooks',
    'stable',
]))

/** Whitelisted scalar keys of a `token-honeypot-detector` verdict row. */
const HONEYPOT_FIELDS = [
    'chain',
    'tokenAddress',
    'symbol',
    'name',
    'decimals',
    'safe',
    'recommendation',
    'riskScore',
    'warnings',
    'errors',
    'analysis',
    'validatedAt',
]

/**
 * Verdict row of `token-honeypot-detector`, trimmed for a model.
 *
 * Keeps the verdict, risk score, warnings and per-check table, but drops the
 * full `pools` list (only the primary pool and a count survive).
 *
 * @param {object} row - dataset row emitted by the Actor
 * @returns {object}
 */
const keepHoneypotRow = (row) => {
    if (row == null || typeof row !== 'object') return row
    const out = pick(row, HONEYPOT_FIELDS)
    if (Array.isArray(row.checks)) {
        out.checks = row.checks.map((check) => ({
            id: check.id,
            status: check.status,
            detail: truncate(check.detail, MAX_DETAIL_CHARS),
        }))
    } else if (row.checks !== undefined) {
        out.checks = row.checks
    }
    if (row.primaryPool != null) out.primaryPool = keepPoolSummary(row.primaryPool)
    if (Array.isArray(row.pools) && row.pools.length > 1) out.poolCount = row.pools.length
    if (row.error) out.error = row.error
    if (row.uncharged) out.uncharged = true
    return out
}

/**
 * Row of `liquidity-pool-scanner`, trimmed to the liquidity-depth fields.
 *
 * @param {object} row - dataset row emitted by the Actor
 * @returns {object}
 */
const keepScanRow = (row) => (row == null || typeof row !== 'object' ? row : pick(row, SCANNER_FIELDS))

/**
 * Row of either Aave liquidation-risk Actor, trimmed to the documented fields.
 *
 * @param {object} row - dataset row emitted by the Actor
 * @returns {object}
 */
const keepAaveRow = (row) => (row == null || typeof row !== 'object' ? row : pick(row, AAVE_FIELDS))

/**
 * Builds the MCP tool result payload: compact JSON text plus the same data as
 * `structuredContent`, trimmed to `maxChars` by dropping rows/summary.
 *
 * @param {object} args
 * @param {string} args.tool     - MCP tool name
 * @param {string} args.actor    - Apify Actor slug that produced the rows
 * @param {string} args.runId    - Apify run id
 * @param {string} args.status   - Apify run status
 * @param {object[]} [args.items] - dataset rows already fetched (at most `maxRows`)
 * @param {number} [args.totalItems] - total rows in the dataset (detects truncation)
 * @param {object|null} [args.summary] - KVS `SUMMARY` record, if any
 * @param {(row: object) => object} [args.keep] - per-row trimmer
 * @param {number} [args.maxChars]
 * @returns {{ text: string, structuredContent: object }}
 */
const buildToolResult = ({
    tool,
    actor,
    runId,
    status,
    items = [],
    totalItems = items.length,
    summary = null,
    keep = (row) => row,
    maxChars = MAX_TEXT_CHARS,
}) => {
    const result = {
        tool,
        actor,
        runId,
        status,
        totalItems,
        returnedItems: 0,
        items: [],
    }
    if (summary != null) result.summary = summary

    result.items = items.map(keep)
    result.returnedItems = result.items.length
    let trimmed = totalItems > result.items.length

    const render = () => {
        if (trimmed) {
            result.truncated = true
            result.note = 'Output trimmed to fit the model context window. Narrow the query or lower maxPools / maxResults to see everything.'
        }
        return JSON.stringify(result)
    }
    let text = render()

    while (text.length > maxChars && result.items.length > 1) {
        result.items.pop()
        trimmed = true
        result.returnedItems = result.items.length
        text = render()
    }
    if (text.length > maxChars && result.summary !== undefined) {
        delete result.summary
        trimmed = true
        text = render()
    }
    while (text.length > maxChars && result.items.length > 0) {
        result.items.pop()
        trimmed = true
        result.returnedItems = result.items.length
        text = render()
    }

    return { text: render(), structuredContent: result }
}

module.exports = {
    DEFAULT_MAX_ROWS,
    MAX_TEXT_CHARS,
    keepHoneypotRow,
    keepScanRow,
    keepAaveRow,
    buildToolResult,
}
