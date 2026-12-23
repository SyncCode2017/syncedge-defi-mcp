/**
 * Tests of `src/apify-runner.js` against a fake ApifyClient — no network.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { createRunner, ActorRunError } = require('../src/apify-runner.js')

/** Minimal fake of the parts of ApifyClient the runner uses. */
const fakeClient = ({
    run = { id: 'run-1', status: 'SUCCEEDED', defaultDatasetId: 'ds-1', defaultKeyValueStoreId: 'kvs-1' },
    items = [],
    total = items.length,
    summary,
    summaryThrows = false,
} = {}) => {
    const calls = []
    return {
        calls,
        actor(slug) {
            return {
                async call(input, options) {
                    calls.push({ kind: 'call', slug, input, options })
                    return run
                },
            }
        },
        dataset(id) {
            return {
                async listItems(options) {
                    calls.push({ kind: 'listItems', datasetId: id, options })
                    return { items, total, count: items.length, offset: 0, limit: options.limit, desc: false }
                },
            }
        },
        keyValueStore(id) {
            return {
                async getRecord(key) {
                    calls.push({ kind: 'getRecord', storeId: id, key })
                    if (summaryThrows) throw new Error('key-value store unavailable')
                    return summary === undefined ? undefined : { key, value: summary }
                },
            }
        },
    }
}

test('callActor runs the Actor with log disabled and reads dataset + SUMMARY', async () => {
    const items = [{ chain: 'base' }, { chain: 'base' }]
    const client = fakeClient({ items, summary: { validated: 2 } })
    const { callActor } = createRunner({ client })

    const outcome = await callActor({ slug: 'syncedge_solutions/token-honeypot-detector', input: { token: '0xabc' }, limit: 5 })

    assert.deepEqual(outcome, {
        runId: 'run-1',
        status: 'SUCCEEDED',
        items,
        totalItems: 2,
        summary: { validated: 2 },
    })

    const call = client.calls.find((entry) => entry.kind === 'call')
    assert.equal(call.slug, 'syncedge_solutions/token-honeypot-detector')
    assert.deepEqual(call.input, { token: '0xabc' })
    assert.equal(call.options.waitSecs, 600)
    assert.equal(call.options.log, null, 'stdout must stay free for JSON-RPC')

    const list = client.calls.find((entry) => entry.kind === 'listItems')
    assert.equal(list.datasetId, 'ds-1')
    assert.equal(list.options.limit, 5)

    const record = client.calls.find((entry) => entry.kind === 'getRecord')
    assert.equal(record.storeId, 'kvs-1')
    assert.equal(record.key, 'SUMMARY')
})

test('callActor reports the dataset total when only a slice was read', async () => {
    const client = fakeClient({ items: [{ a: 1 }], total: 137 })
    const { callActor } = createRunner({ client })

    const outcome = await callActor({ slug: 'syncedge_solutions/liquidity-pool-scanner', input: {}, limit: 1 })

    assert.equal(outcome.items.length, 1)
    assert.equal(outcome.totalItems, 137)
    assert.equal(outcome.summary, null, 'a missing SUMMARY record is not an error')
})

test('callActor tolerates an unreadable SUMMARY record', async () => {
    const client = fakeClient({ summaryThrows: true })
    const { callActor } = createRunner({ client })

    const outcome = await callActor({ slug: 'syncedge_solutions/token-honeypot-detector', input: {} })
    assert.equal(outcome.summary, null)
})

test('a non-SUCCEEDED run throws an ActorRunError carrying the run id and status', async () => {
    const client = fakeClient({ run: { id: 'run-9', status: 'TIMED-OUT', defaultDatasetId: 'ds-9', defaultKeyValueStoreId: 'kvs-9' } })
    const { callActor } = createRunner({ client })

    await assert.rejects(
        callActor({ slug: 'syncedge_solutions/token-honeypot-detector', input: {} }),
        (error) => {
            assert.ok(error instanceof ActorRunError)
            assert.equal(error.runId, 'run-9')
            assert.equal(error.status, 'TIMED-OUT')
            assert.match(error.message, /TIMED-OUT/)
            return true
        },
    )
    assert.equal(client.calls.some((entry) => entry.kind === 'listItems'), false, 'a failed run is not read')
})

test('createRunner requires a token or a client', () => {
    assert.throws(() => createRunner(), /APIFY_TOKEN or a pre-built ApifyClient/)
})
