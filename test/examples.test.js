/**
 * Guards for the example integrations under `examples/`.
 *
 * The n8n blueprints are imported by copy-paste, so their JSON, node versions and
 * Actor slugs must stay valid; the Python guard must keep scoring its fixtures the
 * way the docs promise; and no example may ship a credential.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const { ACTORS } = require('../src/actors.js')

const ROOT = path.join(__dirname, '..')
const EXAMPLES = path.join(ROOT, 'examples')
const read = (...parts) => fs.readFileSync(path.join(EXAMPLES, ...parts), 'utf8')

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(full) : [full]
})

const BLUEPRINTS = ['aave-liquidation-risk-radar.json', 'token-honeypot-gate.json']
const PYTHON_SCRIPT = 'langchain_pre_swap_guard.py'

/** Node types and versions the blueprints are written against. */
const NODE_VERSIONS = {
    'n8n-nodes-base.httpRequest': 4.2,
    'n8n-nodes-base.webhook': 2,
    'n8n-nodes-base.scheduleTrigger': 1.2,
    'n8n-nodes-base.filter': 2.2,
    'n8n-nodes-base.if': 2.2,
    'n8n-nodes-base.code': 2,
    'n8n-nodes-base.respondToWebhook': 1.4,
    'n8n-nodes-base.set': 3.4,
}

/** Published Actors, spelled the way the Apify REST API addresses them (`owner~name`). */
const API_SLUGS = new Set(Object.values(ACTORS).map((actor) => actor.slug.replace('/', '~')))

const blueprint = (file) => JSON.parse(read('n8n', file))

/** Every node reachable from `start` through the workflow's connections. */
const reachable = (workflow, start) => {
    const seen = new Set()
    const queue = [start]
    while (queue.length > 0) {
        const current = queue.shift()
        if (seen.has(current)) continue
        seen.add(current)
        for (const branch of (workflow.connections[current] || { main: [] }).main || []) {
            for (const link of branch || []) queue.push(link.node)
        }
    }
    return seen
}

test('every n8n blueprint is an importable workflow', () => {
    for (const file of BLUEPRINTS) {
        const workflow = blueprint(file)

        assert.ok(workflow.name.length > 0, `${file} needs a workflow name`)
        assert.ok(workflow.nodes.length > 0, `${file} has no nodes`)
        assert.equal(workflow.settings.executionOrder, 'v1', `${file} must pin the v1 execution order`)
        assert.deepEqual(workflow.pinData, {}, `${file} must not ship pinned test data`)

        const ids = workflow.nodes.map((node) => node.id)
        assert.equal(new Set(ids).size, ids.length, `${file} has duplicate node ids`)
        const names = workflow.nodes.map((node) => node.name)
        assert.equal(new Set(names).size, names.length, `${file} has duplicate node names`)

        for (const node of workflow.nodes) {
            assert.ok(node.id && node.name && node.type, `${file}: a node is missing id, name or type`)
            assert.ok(Array.isArray(node.position) && node.position.length === 2, `${file}: ${node.name} has no position`)
            assert.equal(
                node.typeVersion,
                NODE_VERSIONS[node.type],
                `${file}: ${node.name} uses ${node.type} v${node.typeVersion}, expected v${NODE_VERSIONS[node.type]}`,
            )
            assert.ok(node.parameters && typeof node.parameters === 'object', `${file}: ${node.name} has no parameters`)
        }

        for (const [source, spec] of Object.entries(workflow.connections)) {
            assert.ok(names.includes(source), `${file}: connection from unknown node ${source}`)
            for (const branch of spec.main || []) {
                for (const link of branch || []) {
                    assert.ok(names.includes(link.node), `${file}: ${source} links to unknown node ${link.node}`)
                    assert.equal(link.index, 0, `${file}: ${source} links to an unexpected output index`)
                }
            }
        }
    }
})

test('blueprints only call published SyncEdge Actors over authenticated HTTP', () => {
    for (const file of BLUEPRINTS) {
        const workflow = blueprint(file)
        const text = read('n8n', file)

        const slugs = new Set([...text.matchAll(/syncedge_solutions~[a-z0-9-]+/g)].map((match) => match[0]))
        assert.ok(slugs.size > 0, `${file} calls no SyncEdge Actor`)
        for (const slug of slugs) assert.ok(API_SLUGS.has(slug), `${file} calls unpublished Actor ${slug}`)

        for (const node of workflow.nodes.filter((entry) => entry.type === 'n8n-nodes-base.httpRequest')) {
            const url = JSON.stringify(node.parameters.url)
            if (!url.includes('api.apify.com')) continue
            assert.equal(node.parameters.authentication, 'genericCredentialType', `${file}: ${node.name} sends no credential`)
            assert.equal(node.parameters.genericAuthType, 'httpHeaderAuth', `${file}: ${node.name} must use Header Auth`)
            assert.equal(
                node.credentials.httpHeaderAuth.name,
                'Apify token',
                `${file}: ${node.name} must use the "Apify token" credential`,
            )
            assert.equal(url.includes('token='), false, `${file}: ${node.name} puts a token in the URL`)
        }
    }
})

test('the honeypot gate answers every request and blocks before it scans', () => {
    const workflow = blueprint('token-honeypot-gate.json')
    const text = read('n8n', 'token-honeypot-gate.json')
    const byName = Object.fromEntries(workflow.nodes.map((node) => [node.name, node]))

    const webhook = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.webhook')
    assert.ok(webhook, 'the gate must be triggered by a webhook')
    assert.equal(webhook.parameters.httpMethod, 'POST')
    assert.equal(webhook.parameters.responseMode, 'responseNode')

    const responders = [...reachable(workflow, webhook.name)].filter(
        (name) => byName[name].type === 'n8n-nodes-base.respondToWebhook',
    )
    assert.ok(responders.length >= 2, 'a request without a token and a scored request must both answer')

    const blocked = reachable(workflow, 'Blocked verdict')
    assert.equal(blocked.has('Apify liquidity'), false, 'a BLOCK verdict must skip the paid pool scan')
    assert.ok(blocked.has('Respond to Webhook'), 'the blocked branch must still answer the caller')

    assert.ok(reachable(workflow, 'Apify honeypot').has('Apify liquidity'), 'a clean token must be scanned')
    assert.ok(reachable(workflow, 'Compose verdict').has('Respond to Webhook'))
    for (const verdict of ['SAFE', 'MONITOR', 'BLOCK']) {
        assert.ok(text.includes(verdict), `the gate never emits ${verdict}`)
    }
    assert.ok(text.includes('allowed:'), 'the answered verdict carries an `allowed` flag')
    assert.match(text, /not financial advice/i)
})

test('the Aave radar is a scheduled alerts workflow with a capped charge', () => {
    const workflow = blueprint('aave-liquidation-risk-radar.json')
    const text = read('n8n', 'aave-liquidation-risk-radar.json')

    const trigger = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.scheduleTrigger')
    assert.ok(trigger, 'the radar must run on a schedule')
    assert.equal(trigger.parameters.rule.interval[0].field, 'minutes')

    const apify = workflow.nodes.find((node) => node.name === 'Apify Aave alerts')
    assert.match(apify.parameters.jsonBody, /mode: 'alerts'/, 'the radar reads alerts, not a full census')
    const queryNames = apify.parameters.queryParameters.parameters.map((entry) => entry.name)
    assert.ok(queryNames.includes('maxTotalChargeUsd'), 'the radar must cap what one run can cost')
    assert.ok(queryNames.includes('clean'))

    const notify = workflow.nodes.find((node) => node.name === 'Notify webhook')
    assert.match(notify.parameters.url, /\$json\.notifyWebhookUrl/)
    assert.match(text, /notifyFormat/, 'the message body adapts to Slack and Discord')
    assert.match(text, /not financial advice/i)
})

test('no example ships a credential, a .env file or an internal link', () => {
    // Built from fragments so this file does not match itself.
    const secrets = new RegExp([
        'apify' + '_api_[A-Za-z0-9]{10,}',
        'ghp' + '_[A-Za-z0-9]{20,}',
        'github' + '_pat_[A-Za-z0-9_]{10,}',
        '-----BEGIN [A-Z ]*' + 'PRIVATE KEY',
        'sk' + '-[A-Za-z0-9]{20,}',
    ].join('|'))

    for (const file of walk(EXAMPLES)) {
        const relative = path.relative(ROOT, file)
        assert.equal(secrets.test(fs.readFileSync(file, 'utf8')), false, `${relative} looks like it contains a secret`)
        assert.equal(path.basename(relative).startsWith('.env'), false, `${relative} must not be committed`)
    }
    assert.equal(fs.existsSync(path.join(EXAMPLES, '.env')), false)

    // The Make recipes must keep the token as a placeholder header, never inline.
    const make = read('make', 'README.md')
    assert.match(make, /Authorization: Bearer <APIFY_TOKEN>/)
    assert.match(make, /run-sync-get-dataset-items/)
    assert.match(make, /not financial advice/i)
})

test('the examples docs carry the disclaimer and resolve every relative link', () => {
    const docs = walk(EXAMPLES).filter((file) => file.endsWith('.md'))
    assert.deepEqual(
        docs.map((file) => path.relative(EXAMPLES, file)).sort(),
        ['README.md', path.join('make', 'README.md'), path.join('n8n', 'README.md')],
        'every example directory needs a README',
    )

    for (const file of docs) {
        const text = fs.readFileSync(file, 'utf8')
        assert.match(text, /not financial advice/i, `${path.relative(ROOT, file)} is missing the disclaimer`)
        assert.equal(text.includes('docs/INTERNALS.md'), false, `${path.relative(ROOT, file)} links an internal doc`)

        for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
            const target = match[1]
            if (/^(https?:|mailto:|#)/.test(target)) continue
            const relative = target.split('#')[0]
            const resolved = path.resolve(path.dirname(file), relative)
            assert.ok(fs.existsSync(resolved), `${path.relative(ROOT, file)} links a missing file: ${target}`)
        }
    }
})

/** First Python interpreter on PATH, or null when the example checks must be skipped. */
const findPython = () => {
    for (const candidate of ['python3', 'python']) {
        if (spawnSync(candidate, ['--version'], { encoding: 'utf8' }).status === 0) return candidate
    }
    return null
}

/**
 * Runs the Python example with the token blanked out and bytecode writing disabled,
 * so a test can never spend money or leave a `__pycache__` behind.
 */
const runPython = (python, args) => spawnSync(python, args, {
    encoding: 'utf8',
    cwd: EXAMPLES,
    env: { ...process.env, APIFY_TOKEN: '', PYTHONDONTWRITEBYTECODE: '1' },
})

const DRY_RUNS = {
    safe: { verdict: 'SAFE', action: 'proceed', allowed: true, totalUsd: 0.014, liquidityRun: 'dry-run' },
    thin: { verdict: 'MONITOR', action: 'review', allowed: false, totalUsd: 0.012, liquidityRun: 'dry-run' },
    blocked: { verdict: 'BLOCK', action: 'avoid', allowed: false, totalUsd: 0.01, liquidityRun: null },
}

test('the Python guard compiles and imports with the standard library only', (t) => {
    const python = findPython()
    if (!python) return t.skip('python3 is not installed')

    const script = path.join(EXAMPLES, PYTHON_SCRIPT)
    const compiled = spawnSync(
        python,
        ['-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)', script,
            path.join(os.tmpdir(), 'syncedge_pre_swap_guard.pyc')],
        { encoding: 'utf8' },
    )
    assert.equal(compiled.status, 0, `py_compile failed: ${compiled.stderr}`)

    const imported = runPython(python, [
        '-c',
        'import sys; sys.path.insert(0, sys.argv[1]); import langchain_pre_swap_guard as guard; '
        + 'print(guard.DEFAULT_CHAIN, guard.HONEYPOT_ACTOR, guard.LIQUIDITY_ACTOR)',
        EXAMPLES,
    ])
    assert.equal(imported.status, 0, `importing the example failed: ${imported.stderr}`)
    assert.equal(imported.stdout.trim(), 'base syncedge_solutions/token-honeypot-detector syncedge_solutions/liquidity-pool-scanner')
})

test('the Python guard scores its bundled fixtures offline', (t) => {
    const python = findPython()
    if (!python) return t.skip('python3 is not installed')

    for (const [scenario, want] of Object.entries(DRY_RUNS)) {
        const run = runPython(python, [PYTHON_SCRIPT, '--dry-run', scenario, '--json'])
        assert.equal(run.status, 0, `--dry-run ${scenario} failed: ${run.stderr}`)

        const result = JSON.parse(run.stdout)
        assert.equal(result.verdict, want.verdict, `${scenario} verdict`)
        assert.equal(result.action, want.action, `${scenario} action`)
        assert.equal(result.allowed, want.allowed, `${scenario} allowed flag`)
        assert.equal(result.cost.totalUsd, want.totalUsd, `${scenario} cost`)
        assert.equal(result.runs.liquidity, want.liquidityRun, `${scenario} liquidity run`)
        assert.ok(result.reasons.length > 0, `${scenario} must explain itself`)
        assert.match(result.disclaimer, /not financial advice/i)
        assert.match(result.disclaimer, /cannot prove a token is sellable/i)
    }
})

test('the Python guard fails loudly without a token and can gate a script', (t) => {
    const python = findPython()
    if (!python) return t.skip('python3 is not installed')

    const blocked = runPython(python, [PYTHON_SCRIPT, '--dry-run', 'blocked', '--fail-on-block'])
    assert.equal(blocked.status, 2, '--fail-on-block must exit 2 for a BLOCK verdict')

    const safe = runPython(python, [PYTHON_SCRIPT, '--dry-run', 'safe', '--fail-on-block'])
    assert.equal(safe.status, 0, '--fail-on-block must not trip on a SAFE verdict')

    const noArgs = runPython(python, [PYTHON_SCRIPT])
    assert.equal(noArgs.status, 2)
    assert.match(noArgs.stderr, /--token/)

    const noToken = runPython(python, [PYTHON_SCRIPT, '--token', 'base:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'])
    assert.equal(noToken.status, 1, 'a live run without APIFY_TOKEN must fail instead of hanging')
    assert.match(noToken.stderr, /APIFY_TOKEN/)
    assert.match(noToken.stderr, /console\.apify\.com\/settings\/integrations/)
})

test('README and llms.txt index the examples', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
    const llms = fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8')

    assert.match(readme, /^## Examples$/m, 'README.md needs an Examples section')

    const files = [
        'examples/README.md',
        'examples/langchain_pre_swap_guard.py',
        'examples/n8n/token-honeypot-gate.json',
        'examples/n8n/aave-liquidation-risk-radar.json',
        'examples/n8n/README.md',
        'examples/make/README.md',
    ]
    for (const file of files) {
        assert.ok(readme.includes(file), `README.md must link ${file}`)
        assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} is linked but missing`)
    }
    for (const file of ['examples/README.md', 'examples/langchain_pre_swap_guard.py', 'examples/n8n/token-honeypot-gate.json']) {
        assert.ok(llms.includes(file), `llms.txt must mention ${file}`)
    }
})
