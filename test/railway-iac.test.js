// Выполняет .railway/railway.ts с заглушкой SDK: проверяется только логика файла,
// не то, как Railway применит описание
const { test } = require('node:test')
const assert = require('node:assert')
const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const { ROOT, tmpFile } = require('./helpers')

const STUB = `
export const defineRailway = (fn) => fn
export const project = (name, config) => ({ name, ...config })
export const service = (name, config) => ({ name, ...config, env: new Proxy(config.env || {}, { get: (t, k) => t[k] ?? 'ref:' + name + '.' + String(k) }) })
export const volume = (name) => ({ name })
export const github = (repo, options) => ({ repo, ...options })
export const image = (name) => ({ image: name })
export const preserve = () => 'preserve'
`

const evaluate = (values) => {
    const file = tmpFile('railway.ts')
    const dir = path.dirname(file)
    const sdk = path.join(dir, 'node_modules', 'railway')
    fs.mkdirSync(sdk, { recursive: true })
    fs.writeFileSync(
        path.join(sdk, 'package.json'),
        JSON.stringify({ name: 'railway', type: 'module', exports: { './iac': './iac.js' } })
    )
    fs.writeFileSync(path.join(sdk, 'iac.js'), STUB)
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')

    let source = fs.readFileSync(path.join(ROOT, '.railway/railway.ts'), 'utf8')
    for (const [name, value] of Object.entries(values)) {
        const line = new RegExp(`^const ${name} = [^;]*;`, 'm')
        assert.match(source, line, `нет константы ${name}`)
        source = source.replace(line, `const ${name} = ${JSON.stringify(value)};`)
    }
    fs.writeFileSync(file, source)
    fs.writeFileSync(
        path.join(dir, 'main.js'),
        `const { default: define } = await import('./railway.ts')
         console.log(JSON.stringify(define().resources))`
    )
    return spawnSync(
        process.execPath,
        ['--experimental-strip-types', '--no-warnings', 'main.js'],
        { cwd: dir, encoding: 'utf8' }
    )
}

const resources = (values) => {
    const result = evaluate(values)
    assert.strictEqual(result.status, 0, result.stderr)
    return Object.fromEntries(JSON.parse(result.stdout).map((r) => [r.name, r]))
}

test('Railway деплоит main, а cron публикует ежедневно', () => {
    const found = resources({})
    assert.strictEqual(found.bot.source.branch, 'main')
    assert.ok(found['publish-today-events'], 'нет cron-сервиса')
    assert.doesNotMatch(found['publish-today-events'].source.image, /:latest$/)
    assert.strictEqual(found['publish-today-events'].deploy.cronSchedule, '0 3 * * *')
})

test('бот пишет в боевой канал: тестовых переопределений нет', () => {
    const { env } = resources({}).bot
    assert.ok(!('PUBLIC_CHANNEL_ID' in env))
    assert.ok(!('BOT_USERNAME' in env))
})
