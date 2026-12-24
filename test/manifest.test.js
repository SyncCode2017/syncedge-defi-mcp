/**
 * Publication guards: the manifest (`server.json`), `package.json`, the README,
 * `llms.txt` and the code's tool registry must agree, and no secret or internal
 * document may be committed.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { ACTORS } = require('../src/actors.js')
const { TOOL_DEFINITIONS } = require('../src/server.js')

const ROOT = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8')

const pkg = JSON.parse(read('package.json'))
const serverJson = JSON.parse(read('server.json'))
const readme = read('README.md')
const llms = read('llms.txt')

const APIFY_ACTORS = [
    ['token-honeypot-detector', 'FTaXL8fxmDkxxMsRf'],
    ['liquidity-pool-scanner', '57spwUSwxjgCXo2rN'],
    ['aave-v3-multichain-liquidation-risk-radar', 'NYdzcCRFzHztkPlNZ'],
    ['aave-v3-multichain-liquidation-risk-radar-premium', 'cXMibmxAprKAWiDoI'],
    ['syllabus-resource-aggregator', 'e6cJRFbKODXpz2MW2'],
]

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === '.git') return []
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(full) : [full]
})

test('server.json is a valid registry manifest for the npm package', () => {
    assert.match(serverJson.name, /^io\.github\.[A-Za-z0-9-]+\/[a-z0-9._-]+$/)
    assert.equal(serverJson.name, pkg.mcpName)
    assert.equal(serverJson.version, pkg.version)
    assert.ok(serverJson.description.length >= 30, 'registry description is long enough to be indexed')
    assert.ok(serverJson.description.length <= 100, 'the registry rejects descriptions longer than 100 chars')
    assert.equal(serverJson.repository.source, 'github')
    assert.equal(serverJson.repository.url, 'https://github.com/SyncCode2017/syncedge-defi-mcp')

    assert.equal(serverJson.packages.length, 1)
    const [entry] = serverJson.packages
    assert.equal(entry.registryType, 'npm')
    assert.equal(entry.identifier, pkg.name)
    assert.equal(entry.version, pkg.version)
    assert.equal(entry.transport.type, 'stdio')

    const env = entry.environmentVariables.find((variable) => variable.name === 'APIFY_TOKEN')
    assert.ok(env, 'APIFY_TOKEN must be declared')
    assert.equal(env.isRequired, true)
    assert.equal(env.isSecret, true)
})

test('package.json ships the stdio entry point with a shebang and exec bit', () => {
    assert.equal(pkg.bin['syncedge-defi-mcp'], 'src/index.js')
    assert.equal(pkg.main, 'src/server.js', 'main exposes createServer for programmatic use')
    assert.deepEqual([...pkg.files].sort(), ['LICENSE', 'README.md', 'llms.txt', 'server.json', 'src'].sort())
    assert.equal(pkg.publishConfig.access, 'public')
    assert.match(pkg.engines.node, />= ?20/)

    const indexPath = path.join(ROOT, 'src', 'index.js')
    assert.ok(read('src', 'index.js').startsWith('#!/usr/bin/env node'), 'entry point has a shebang')
    fs.accessSync(indexPath, fs.constants.X_OK)

    const testScript = pkg.scripts.test
    assert.match(testScript, /node --test/)
})

test('the tool catalogue, the Actor registry and the README agree', () => {
    const toolNames = TOOL_DEFINITIONS.map((tool) => tool.name).sort()
    assert.deepEqual(Object.keys(ACTORS).sort(), toolNames, 'every tool has exactly one Actor')
    for (const tool of TOOL_DEFINITIONS) {
        assert.ok(readme.includes(`\`${tool.name}\``), `README documents ${tool.name}`)
    }
    assert.match(readme, /claude_desktop_config\.json/)
    assert.match(readme, /\.cursor\/mcp\.json/)
    assert.match(readme, /"command": "npx"/)
    assert.match(readme, /"args": \["-y", "syncedge-defi-mcp"\]/)
    assert.match(readme, /APIFY_TOKEN/)
    assert.match(readme, /not financial advice/i)
    assert.match(readme, /## For AI Agents/)
    assert.match(readme, /always invoke `check_token_honeypot`/)
})

test('llms.txt indexes every published Apify Actor with its id', () => {
    for (const [slug, id] of APIFY_ACTORS) {
        assert.ok(llms.includes(`syncedge_solutions/${slug}`), `llms.txt links ${slug}`)
        assert.ok(llms.includes(id), `llms.txt lists Actor id ${id}`)
    }
    for (const tool of TOOL_DEFINITIONS) {
        assert.ok(llms.includes(`\`${tool.name}\``), `llms.txt names ${tool.name}`)
    }
    assert.match(llms, /^# /, 'llms.txt starts with an H1 per the llms.txt spec')
    assert.match(llms, /^> /m, 'llms.txt has a blockquote summary')
})

test('no secret, .env or internal document is committed', () => {
    // Built from fragments so this file does not match itself.
    const secrets = new RegExp([
        'apify' + '_api_[A-Za-z0-9]{10,}',
        'ghp' + '_[A-Za-z0-9]{20,}',
        'github' + '_pat_[A-Za-z0-9_]{10,}',
        '-----BEGIN [A-Z ]*' + 'PRIVATE KEY',
        'sk' + '-[A-Za-z0-9]{20,}',
    ].join('|'))
    for (const file of walk(ROOT)) {
        if (file.endsWith('package-lock.json')) continue
        const relative = path.relative(ROOT, file)
        assert.equal(secrets.test(fs.readFileSync(file, 'utf8')), false, `${relative} looks like it contains a secret`)
        if (relative !== '.env.example') {
            assert.equal(path.basename(relative).startsWith('.env'), false, `${relative} must not be committed`)
        }
    }

    const gitignore = read('.gitignore')
    assert.match(gitignore, /^node_modules\/?$/m)
    assert.match(gitignore, /^\.env$/m)
    assert.equal(fs.existsSync(path.join(ROOT, '.env')), false)

    const envExample = read('.env.example')
    assert.match(envExample, /^APIFY_TOKEN=\s*$/m, '.env.example leaves the token blank')

    for (const banned of ['INTERNALS.md', 'DEPLOY.md', 'docs/INTERNALS.md']) {
        assert.equal(fs.existsSync(path.join(ROOT, banned)), false, `${banned} is internal and must not be published`)
    }
})
