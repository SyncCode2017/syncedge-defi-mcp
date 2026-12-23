/**
 * Unit tests for the output shaping in `src/format.js` — no network, no MCP.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const {
    DEFAULT_MAX_ROWS,
    MAX_TEXT_CHARS,
    keepHoneypotRow,
    keepScanRow,
    keepAaveRow,
    buildToolResult,
} = require('../src/format.js')

const honeypotRow = () => ({
    chain: 'base',
    tokenAddress: '0x1111111111111111111111111111111111111111',
    symbol: 'TEST',
    name: 'Test Token',
    decimals: 18,
    totalSupply: '1000000000000000000000',
    safe: false,
    recommendation: 'BLOCK',
    riskScore: 100,
    warnings: ['warn'],
    errors: ['err'],
    checks: [
        { id: 'honeypot', label: 'Honeypot', status: 'fail', detail: 'd'.repeat(600) },
        { id: 'burn', label: 'Burn', status: 'pass', detail: 'ok' },
    ],
    analysis: { isPaused: false, hasTransferTax: true },
    dex: 'uniswapV3',
    primaryPool: {
        dex: 'uniswapV3',
        poolType: 'v3',
        pairId: 'pair-1',
        poolAddress: '0xpool',
        quoteToken: '0xquote',
        quoteSymbol: 'WETH',
        fee: 3000,
        tickSpacing: 60,
        hooks: null,
        stable: null,
        discoveredVia: 'enumeration',
    },
    pools: [{ dex: 'uniswapV3' }, { dex: 'aerodrome' }],
    uncharged: false,
    error: null,
    validatedAt: '2026-01-01T00:00:00.000Z',
})

const scanRow = () => ({
    chain: 'base',
    dex: 'uniswapV3',
    poolType: 'v3',
    poolAddress: '0xpool',
    poolId: null,
    tokenAddress: '0xtoken',
    tokenSymbol: 'TEST',
    quoteSymbol: 'WETH',
    fee: 3000,
    tickSpacing: 60,
    sqrtPriceX96: '79228162514264337593543950336',
    tick: 200000,
    liquidity: '1234567890',
    reserves: [{ token: '0xtoken', amount: '1' }],
    priceQuotePerToken: 0.001,
    priceWeth: 0.001,
    liquidityWeth: 2.5,
    tvlWethEstimate: 5,
    createdAtBlock: 123456,
    transactionHash: '0xtx',
    discoveredVia: 'enumeration',
    recommendation: 'SAFE',
    uncharged: false,
    error: null,
    scannedAt: '2026-01-01T00:00:00.000Z',
})

const aaveRow = () => ({
    mode: 'atRisk',
    chain: 'base',
    protocol: 'aave-v3',
    address: '0xborrower',
    healthFactor: 1.02,
    riskBand: 'critical',
    totalCollateralUsd: 50000,
    totalDebtUsd: 40000,
    ltvPct: 80,
    collateral: [{ asset: 'WETH', amount: 20, usd: 50000 }],
    debt: [{ asset: 'USDC', amount: 40000, usd: 40000 }],
    dataAsOf: '2026-01-01T00:00:00.000Z',
    ageSeconds: 61,
    uncharged: false,
    somethingInternal: 'drop me',
})

test('keepHoneypotRow keeps the verdict, trims checks and drops the pool list', () => {
    const kept = keepHoneypotRow(honeypotRow())
    assert.equal(kept.safe, false)
    assert.equal(kept.recommendation, 'BLOCK')
    assert.equal(kept.riskScore, 100)
    assert.equal(kept.poolCount, 2)
    assert.equal(kept.pools, undefined)
    assert.equal(kept.primaryPool.poolAddress, '0xpool')
    assert.equal(kept.primaryPool.quoteToken, undefined, 'primaryPool is whitelisted')
    assert.equal(kept.checks.length, 2)
    assert.deepEqual(Object.keys(kept.checks[0]).sort(), ['detail', 'id', 'status'])
    assert.ok(kept.checks[0].detail.length <= 240, 'check detail is truncated')
    assert.equal(kept.uncharged, undefined)
})

test('keepHoneypotRow passes non-objects through', () => {
    assert.equal(keepHoneypotRow(null), null)
})

test('keepScanRow drops raw tick, liquidity and reserve arrays', () => {
    const kept = keepScanRow(scanRow())
    assert.equal(kept.tvlWethEstimate, 5)
    assert.equal(kept.poolAddress, '0xpool')
    assert.equal(kept.sqrtPriceX96, undefined)
    assert.equal(kept.reserves, undefined)
    assert.equal(kept.liquidity, undefined)
})

test('keepAaveRow keeps the documented fields only', () => {
    const kept = keepAaveRow(aaveRow())
    assert.equal(kept.healthFactor, 1.02)
    assert.equal(kept.riskBand, 'critical')
    assert.deepEqual(kept.collateral, [{ asset: 'WETH', amount: 20, usd: 50000 }])
    assert.equal(kept.protocol, undefined)
    assert.equal(kept.somethingInternal, undefined)
})

test('buildToolResult returns compact JSON text and matching structuredContent', () => {
    const { text, structuredContent } = buildToolResult({
        tool: 'check_token_honeypot',
        actor: 'syncedge_solutions/token-honeypot-detector',
        runId: 'run-1',
        status: 'SUCCEEDED',
        items: [honeypotRow()],
        totalItems: 1,
        summary: { validated: 1 },
        keep: keepHoneypotRow,
    })
    assert.equal(text.includes('\n'), false, 'text is compact JSON on one line')
    assert.deepEqual(JSON.parse(text), structuredContent)
    assert.equal(structuredContent.runId, 'run-1')
    assert.equal(structuredContent.totalItems, 1)
    assert.equal(structuredContent.returnedItems, 1)
    assert.equal(structuredContent.truncated, undefined)
    assert.deepEqual(structuredContent.summary, { validated: 1 })
    assert.ok(text.length < 4000, 'a single honeypot row stays small')
})

test('buildToolResult flags rows cut off by the row cap', () => {
    const rows = Array.from({ length: DEFAULT_MAX_ROWS }, scanRow)
    const { structuredContent } = buildToolResult({
        tool: 'scan_liquidity_pools',
        actor: 'syncedge_solutions/liquidity-pool-scanner',
        runId: 'run-2',
        status: 'SUCCEEDED',
        items: rows,
        totalItems: 57,
        keep: keepScanRow,
    })
    assert.equal(structuredContent.returnedItems, DEFAULT_MAX_ROWS)
    assert.equal(structuredContent.totalItems, 57)
    assert.equal(structuredContent.truncated, true)
    assert.match(structuredContent.note, /trimmed/)
})

test('buildToolResult shrinks the payload to stay under maxChars', () => {
    const rows = Array.from({ length: 10 }, aaveRow)
    const { text, structuredContent } = buildToolResult({
        tool: 'scan_aave_liquidations',
        actor: 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar',
        runId: 'run-3',
        status: 'SUCCEEDED',
        items: rows,
        totalItems: 10,
        summary: { borrowers: 10 },
        keep: keepAaveRow,
        maxChars: 2000,
    })
    assert.ok(text.length <= 2000, `text is ${text.length} chars`)
    assert.equal(structuredContent.truncated, true)
    assert.ok(structuredContent.returnedItems < 10)
    assert.equal(structuredContent.returnedItems, structuredContent.items.length)
    assert.ok(MAX_TEXT_CHARS > 2000)
})

test('buildToolResult can empty the rows and summary when even one row is too big', () => {
    const { text, structuredContent } = buildToolResult({
        tool: 'scan_liquidity_pools',
        actor: 'syncedge_solutions/liquidity-pool-scanner',
        runId: 'run-4',
        status: 'SUCCEEDED',
        items: [scanRow(), scanRow()],
        totalItems: 2,
        summary: { huge: 'x'.repeat(500) },
        maxChars: 400,
    })
    assert.ok(text.length <= 400, `text is ${text.length} chars`)
    assert.equal(structuredContent.items.length, 0)
    assert.equal(structuredContent.returnedItems, 0)
    assert.equal(structuredContent.summary, undefined)
    assert.equal(structuredContent.truncated, true)
})
