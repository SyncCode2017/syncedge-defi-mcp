/**
 * End-to-end tests of the MCP tool surface: a real `McpServer` + `Client`
 * pair over `InMemoryTransport`, with a fake Actor runner (no Apify calls).
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js')

const { createServer, toToolErrorMessage, TOOL_DEFINITIONS } = require('../src/server.js')
const { ToolInputError } = require('../src/actors.js')
const { ActorRunError } = require('../src/apify-runner.js')

const TOOL_NAMES = [
    'check_token_honeypot',
    'scan_liquidity_pools',
    'scan_aave_liquidations',
    'scan_aave_liquidations_premium',
]

/** Connects a fresh server + client pair over an in-memory transport. */
const connect = async (callActor) => {
    const server = createServer({ callActor, version: '9.9.9' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: 'syncedge-defi-mcp-test', version: '1.0.0' })
    await client.connect(clientTransport)
    return { client, server }
}

/** Fake runner that records every request and replays canned rows. */
const fakeRunner = ({ items = [], totalItems, summary = null } = {}) => {
    const requests = []
    const callActor = async (request) => {
        requests.push(request)
        return { runId: 'run-abc123', status: 'SUCCEEDED', items, totalItems: totalItems ?? items.length, summary }
    }
    return { requests, callActor }
}

const parseText = (result) => JSON.parse(result.content[0].text)

const honeypotRow = {
    chain: 'base',
    tokenAddress: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    symbol: 'USDC',
    safe: true,
    recommendation: 'SAFE',
    riskScore: 0,
    warnings: [],
    errors: [],
    checks: [{ id: 'honeypot', label: 'Honeypot', status: 'pass', detail: 'ok' }],
    analysis: { isUpgradeable: false },
    primaryPool: { dex: 'uniswapV3', poolAddress: '0xpool', quoteSymbol: 'WETH' },
    pools: [{ dex: 'uniswapV3' }, { dex: 'aerodrome' }],
    validatedAt: '2026-01-01T00:00:00.000Z',
}

test('initialize reports the server name, version and instructions', async () => {
    const { client } = await connect(fakeRunner().callActor)
    const info = client.getServerVersion()
    assert.equal(info.name, 'syncedge-defi-mcp')
    assert.equal(info.version, '9.9.9')
    assert.match(client.getInstructions() || '', /pay-per-event Apify Actors/)
})

test('tools/list exposes the four DeFi tools with descriptions and hints', async () => {
    const { client } = await connect(fakeRunner().callActor)
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...TOOL_NAMES].sort())
    assert.equal(tools.length, TOOL_DEFINITIONS.length)
    for (const tool of tools) {
        assert.ok(tool.description.length > 200, `${tool.name} needs a real description for the model`)
        assert.equal(tool.annotations.readOnlyHint, true)
        assert.equal(tool.annotations.destructiveHint, false)
        assert.equal(tool.inputSchema.type, 'object')
    }
    const honeypot = tools.find((tool) => tool.name === 'check_token_honeypot')
    assert.deepEqual(honeypot.inputSchema.required, ['token'])
    const scanner = tools.find((tool) => tool.name === 'scan_liquidity_pools')
    assert.deepEqual(scanner.inputSchema.properties.chain.enum, ['base', 'robinhood'])
    const aave = tools.find((tool) => tool.name === 'scan_aave_liquidations')
    assert.deepEqual(aave.inputSchema.properties.chain.enum, ['base', 'ethereum', 'arbitrum'])
})

test('check_token_honeypot runs the honeypot Actor and trims the verdict row', async () => {
    const { requests, callActor } = fakeRunner({ items: [honeypotRow], summary: { validated: 1 } })
    const { client } = await connect(callActor)

    const result = await client.callTool({
        name: 'check_token_honeypot',
        arguments: {
            token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
            chain: 'robinhood',
            walletAddress: '0x1111111111111111111111111111111111111111',
        },
    })

    assert.equal(result.isError, undefined)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].slug, 'syncedge_solutions/token-honeypot-detector')
    assert.deepEqual(requests[0].input, {
        token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        defaultChain: 'robinhood',
        walletAddress: '0x1111111111111111111111111111111111111111',
    })
    assert.equal(requests[0].limit, 20)

    const payload = parseText(result)
    assert.equal(payload.tool, 'check_token_honeypot')
    assert.equal(payload.actor, 'syncedge_solutions/token-honeypot-detector')
    assert.equal(payload.runId, 'run-abc123')
    assert.equal(payload.items[0].recommendation, 'SAFE')
    assert.equal(payload.items[0].poolCount, 2)
    assert.equal(payload.items[0].pools, undefined)
    assert.deepEqual(payload.summary, { validated: 1 })
    assert.deepEqual(result.structuredContent, payload)
})

test('check_token_honeypot defaults to Base and forwards the boolean/number flags', async () => {
    const { requests, callActor } = fakeRunner({ items: [honeypotRow] })
    const { client } = await connect(callActor)

    await client.callTool({
        name: 'check_token_honeypot',
        arguments: { token: 'base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', checkSourceCode: false, burnCheckDelayMs: 5000 },
    })

    assert.deepEqual(requests[0].input, {
        token: 'base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        defaultChain: 'base',
        checkSourceCode: false,
        burnCheckDelayMs: 5000,
    })
})

test('scan_liquidity_pools scan mode passes the token and the default row cap', async () => {
    const { requests, callActor } = fakeRunner({ items: [], totalItems: 0 })
    const { client } = await connect(callActor)

    await client.callTool({
        name: 'scan_liquidity_pools',
        arguments: { token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', sortBy: 'liquidity', minTvlWeth: 5 },
    })

    assert.equal(requests[0].slug, 'syncedge_solutions/liquidity-pool-scanner')
    assert.deepEqual(requests[0].input, {
        mode: 'scan',
        defaultChain: 'base',
        maxPools: 20,
        sortBy: 'liquidity',
        minTvlWeth: 5,
        token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    })
    assert.equal(requests[0].limit, 20)
})

test('scan_liquidity_pools newPools mode needs no token and honours maxPools', async () => {
    const { requests, callActor } = fakeRunner({ items: [] })
    const { client } = await connect(callActor)

    await client.callTool({
        name: 'scan_liquidity_pools',
        arguments: { mode: 'newPools', chain: 'robinhood', lookbackBlocks: 300, maxPools: 50 },
    })

    assert.deepEqual(requests[0].input, {
        mode: 'newPools',
        defaultChain: 'robinhood',
        maxPools: 50,
        chains: ['robinhood'],
        lookbackBlocks: 300,
    })
    assert.equal(requests[0].limit, 50)
})

test('scan_liquidity_pools scan mode without a token returns an actionable error', async () => {
    const { requests, callActor } = fakeRunner()
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'scan_liquidity_pools', arguments: { mode: 'scan' } })

    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /needs a `token`/)
    assert.equal(requests.length, 0, 'the Actor must not be started for invalid arguments')
})

test('scan_liquidity_pools reads at most 200 rows even when maxPools is 0', async () => {
    const { requests, callActor } = fakeRunner({ items: [] })
    const { client } = await connect(callActor)

    await client.callTool({ name: 'scan_liquidity_pools', arguments: { token: '0xabc', maxPools: 0 } })

    assert.equal(requests[0].input.maxPools, 0)
    assert.equal(requests[0].limit, 200)
})

test('scan_aave_liquidations defaults to atRisk on Base with 20 rows', async () => {
    const { requests, callActor } = fakeRunner({ items: [{ mode: 'atRisk', chain: 'base', address: '0xborrower', healthFactor: 0.98, riskBand: 'liquidatable', internal: 'drop' }] })
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: {} })

    assert.equal(requests[0].slug, 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar')
    assert.deepEqual(requests[0].input, { mode: 'atRisk', chain: 'base', maxResults: 20 })
    assert.equal(requests[0].limit, 20)

    const payload = parseText(result)
    assert.equal(payload.items[0].healthFactor, 0.98)
    assert.equal(payload.items[0].internal, undefined)
})

test('scan_aave_liquidations forwards mode-specific arguments only', async () => {
    const { requests, callActor } = fakeRunner({ items: [] })
    const { client } = await connect(callActor)

    await client.callTool({
        name: 'scan_aave_liquidations',
        arguments: {
            mode: 'wallets',
            chain: 'ethereum',
            walletAddresses: ['0x1111111111111111111111111111111111111111'],
            maxHealthFactor: 1.1,
            minDebtUsd: 500,
            maxResults: 5,
            heatmapAsset: 'WETH',
            alertTypes: ['hf_below_threshold'],
        },
    })

    assert.deepEqual(requests[0].input, {
        mode: 'wallets',
        chain: 'ethereum',
        maxResults: 5,
        maxHealthFactor: 1.1,
        minDebtUsd: 500,
        walletAddresses: ['0x1111111111111111111111111111111111111111'],
    })
    assert.equal(requests[0].limit, 5)

    await client.callTool({
        name: 'scan_aave_liquidations',
        arguments: { mode: 'heatmap', heatmapAsset: 'cbBTC', heatmapShocksPct: [-5, -10] },
    })

    assert.deepEqual(requests[1].input, {
        mode: 'heatmap',
        chain: 'base',
        maxResults: 20,
        heatmapAsset: 'cbBTC',
        heatmapShocksPct: [-5, -10],
    })
})

test('scan_aave_liquidations wallets mode without addresses is rejected before the Actor runs', async () => {
    const { requests, callActor } = fakeRunner()
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: { mode: 'wallets' } })

    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /walletAddresses/)
    assert.equal(requests.length, 0)
})

test('the premium tool runs the premium Actor with 15 s freshness wording', async () => {
    const { requests, callActor } = fakeRunner({ items: [] })
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations_premium', arguments: { chain: 'arbitrum' } })

    assert.equal(requests[0].slug, 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium')
    assert.deepEqual(requests[0].input, { mode: 'atRisk', chain: 'arbitrum', maxResults: 20 })
    assert.equal(result.isError, undefined)

    const { tools } = await client.listTools()
    const premium = tools.find((tool) => tool.name === 'scan_aave_liquidations_premium')
    assert.match(premium.description, /15 s/)
    assert.match(premium.description, /4x/)
})

test('a failed Actor run comes back as isError with the run link', async () => {
    const callActor = async () => {
        throw new ActorRunError('run exploded', { runId: 'run-bad', status: 'FAILED' })
    }
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'check_token_honeypot', arguments: { token: '0xabc' } })

    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /did not succeed \(FAILED\)/)
    assert.match(result.content[0].text, /console\.apify\.com\/actors\/runs\/run-bad/)
    assert.equal(result.structuredContent, undefined)
})

test('a rejected APIFY_TOKEN is explained instead of surfacing a raw 401', async () => {
    const callActor = async () => {
        throw Object.assign(new Error('Unauthorized'), { statusCode: 401, type: 'token-not-valid' })
    }
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: {} })

    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /APIFY_TOKEN/)
    assert.match(result.content[0].text, /console\.apify\.com\/settings\/integrations/)
})

test('rows beyond the row cap are flagged as truncated', async () => {
    const items = Array.from({ length: 20 }, (_, index) => ({ chain: 'base', poolAddress: `0x${index}`, tvlWethEstimate: index }))
    const { callActor } = fakeRunner({ items, totalItems: 137 })
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'scan_liquidity_pools', arguments: { token: '0xabc' } })

    const payload = parseText(result)
    assert.equal(payload.totalItems, 137)
    assert.equal(payload.returnedItems, 20)
    assert.equal(payload.truncated, true)
    assert.ok(result.content[0].text.length < 48000)
})

test('toToolErrorMessage maps the common Apify failures to actionable text', () => {
    assert.equal(toToolErrorMessage(new ToolInputError('bad token')), 'Invalid arguments: bad token')
    assert.match(toToolErrorMessage(Object.assign(new Error('nope'), { statusCode: 403 })), /denied access \(403/)
    assert.match(toToolErrorMessage(Object.assign(new Error('nope'), { statusCode: 404 })), /returned 404/)
    assert.match(toToolErrorMessage(Object.assign(new Error('slow down'), { statusCode: 429 })), /rate limit/)
    assert.match(toToolErrorMessage(Object.assign(new Error('bad input'), { type: 'invalid-input' })), /rejected the Actor input: bad input/)
    assert.equal(
        toToolErrorMessage(Object.assign(new Error('boom'), { statusCode: 500 })),
        'Apify call failed (HTTP 500): boom',
    )
    assert.match(toToolErrorMessage(new Error('socket hang up')), /socket hang up/)
})
