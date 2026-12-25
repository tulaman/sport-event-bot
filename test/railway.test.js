const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const { tmpFile, run, evaluate, migrate, start, startScript } = require('./helpers')

const CONFIG = `const c = require('./config');
console.log(JSON.stringify([c.WEBHOOK_DOMAIN, c.public_channel_id, c.BOT_USERNAME]))`

test('без переменных окружения берутся значения из production.json', () => {
    const [domain, channel, bot] = evaluate(CONFIG, { NODE_ENV: 'production' })
    assert.match(domain, /ondigitalocean/)
    assert.strictEqual(channel, '-1001285034229')
    assert.strictEqual(bot, 'RunOrelBot')
})

test('домен Railway, канал и имя бота переопределяются окружением', () => {
    const values = evaluate(CONFIG, {
        NODE_ENV: 'production',
        RAILWAY_PUBLIC_DOMAIN: 'bot.up.railway.app',
        PUBLIC_CHANNEL_ID: '-100999',
        BOT_USERNAME: 'TestBot',
    })
    assert.deepStrictEqual(values, [
        'https://bot.up.railway.app',
        '-100999',
        'TestBot',
    ])
})

const DIALECT = `const { sequelize } = require('./db');
const cli = require('./config/database.js')[process.env.NODE_ENV];
console.log(JSON.stringify([sequelize.getDialect(), cli.dialect]));
process.exit(0)`

test('в production со STORAGE используется SQLite', () => {
    const dialects = evaluate(DIALECT, {
        NODE_ENV: 'production',
        STORAGE: tmpFile('a.sqlite'),
    })
    assert.deepStrictEqual(dialects, ['sqlite', 'sqlite'])
})

test('в production без STORAGE остаётся MySQL (приложение в DO)', () => {
    const result = evaluate(
        `const { sequelize } = require('./db');
         const cli = require('./config/database.js').production;
         console.log(JSON.stringify([sequelize.getDialect(), cli.dialect]));
         process.exit(0)`,
        { NODE_ENV: 'production', DB_PASSWORD: 'x' }
    )
    assert.deepStrictEqual(result, ['mysql', 'mysql'])
})

test('на базе из миграций работают участники событий', () => {
    const env = { NODE_ENV: 'production', STORAGE: tmpFile('schema.sqlite') }
    migrate(env)
    const count = evaluate(
        `const { Event, User } = require('./db');
         (async () => {
             const user = await User.create({ username: 'a', telegram_id: '1' })
             const event = await Event.create({ date: new Date(), time: '07:00', type: 'run', location: 'park', author_id: user.id })
             await event.addParticipant(user)
             console.log(JSON.stringify((await event.getParticipants()).length))
             process.exit(0)
         })()`,
        env
    )
    assert.strictEqual(count, 1)
})

test('подключение activity_monitor без TG_API_* не завершает процесс', () => {
    const result = run(
        ['-e', "require('./activity_monitor'); console.log('alive'); process.exit(0)"],
        { NODE_ENV: 'development' }
    )
    assert.strictEqual(result.status, 0, result.stderr)
    assert.match(result.stdout, /alive/)
})

test('на Railway без PUBLISH_TOKEN публикация закрыта, в DO открыта', () => {
    const { isPublishAuthorized } = require('../utils')
    assert.strictEqual(isPublishAuthorized(undefined, '', { required: true }), false)
    assert.strictEqual(isPublishAuthorized('Bearer ', '', { required: true }), false)
    assert.strictEqual(isPublishAuthorized(undefined, '', { required: false }), true)
})

test('приложение на SQLite без токена не публикует', async (t) => {
    const env = {
        NODE_ENV: 'production',
        STORAGE: tmpFile('open.sqlite'),
        TG_TOKEN: '123:test',
        PORT: '38124',
        PUBLISH_TOKEN: '',
        WEBHOOK_DOMAIN: 'https://example.test',
    }
    migrate(env)
    const app = start(['-r', './test/stub-telegram.js', 'app.js'], env)
    t.after(() => app.kill('SIGKILL'))
    await waitFor(app, /Listening/)
    const response = await fetch('http://127.0.0.1:38124/publish-today-events')
    assert.strictEqual(response.status, 401)
})

const waitFor = (child, pattern) =>
    new Promise((resolve, reject) => {
        let output = ''
        const timer = setTimeout(
            () => reject(new Error(`timeout:\n${output}`)),
            30000
        )
        const onData = (chunk) => {
            output += chunk
            if (pattern.test(output)) {
                clearTimeout(timer)
                resolve()
            }
        }
        child.stdout.on('data', onData)
        child.stderr.on('data', onData)
        child.on('exit', (code) => {
            clearTimeout(timer)
            reject(new Error(`exit ${code}:\n${output}`))
        })
    })

test('приложение на SQLite защищает публикацию токеном', async (t) => {
    const env = {
        NODE_ENV: 'production',
        STORAGE: tmpFile('app.sqlite'),
        TG_TOKEN: '123:test',
        PORT: '38123',
        PUBLISH_TOKEN: 's3cret',
        WEBHOOK_DOMAIN: 'https://example.test',
        PUBLIC_CHANNEL_ID: '-100999',
    }
    migrate(env)
    const app = start(['-r', './test/stub-telegram.js', 'app.js'], env)
    let log = ''
    app.stdout.on('data', (chunk) => (log += chunk))
    t.after(() => app.kill('SIGKILL'))
    await waitFor(app, /Listening/)

    const url = 'http://127.0.0.1:38123'
    assert.strictEqual((await fetch(`${url}/about`)).status, 200)
    assert.strictEqual(
        (await fetch(`${url}/publish-today-events`)).status,
        401
    )
    const wrong = await fetch(`${url}/publish-today-events`, {
        headers: { Authorization: 'Bearer nope' },
    })
    assert.strictEqual(wrong.status, 401)
    assert.doesNotMatch(log, /TG sendMessage/)

    const ok = await fetch(`${url}/publish-today-events`, {
        headers: { Authorization: 'Bearer s3cret' },
    })
    assert.strictEqual(ok.status, 200)
    assert.match(log, /TG sendMessage .*"chat_id":"-100999"/)
})

test('MAINTENANCE=1 держит сервис запущенным без бота и базы', async (t) => {
    const env = {
        NODE_ENV: 'production',
        STORAGE: tmpFile('maintenance.sqlite'),
        PORT: '38126',
        MAINTENANCE: '1',
    }
    // Негодный файл, из-за которого обычный старт падал бы
    fs.writeFileSync(`${env.STORAGE}.incoming`, 'обрезанный файл'.repeat(100))
    const app = startScript('start:railway', env)
    t.after(() => process.kill(-app.pid, 'SIGKILL'))
    await waitFor(app, /Режим обслуживания/)

    const url = 'http://127.0.0.1:38126'
    assert.strictEqual((await fetch(`${url}/about`)).status, 200)
    const update = await fetch(`${url}/telegraf/abc`, { method: 'POST' })
    assert.strictEqual(update.status, 503)
    assert.ok(!fs.existsSync(env.STORAGE), 'база не должна создаваться')
    assert.ok(fs.existsSync(`${env.STORAGE}.incoming`))
})

for (const signal of ['SIGTERM', 'SIGINT']) {
    test(`в режиме webhook ${signal} завершает процесс без ошибки`, async (t) => {
        const env = {
            NODE_ENV: 'production',
            STORAGE: tmpFile('stop.sqlite'),
            TG_TOKEN: '123:test',
            PORT: signal === 'SIGTERM' ? '38127' : '38128',
            WEBHOOK_DOMAIN: 'https://example.test',
        }
        migrate(env)
        const app = start(['-r', './test/stub-telegram.js', 'app.js'], env)
        t.after(() => app.kill('SIGKILL'))
        let errors = ''
        app.stderr.on('data', (chunk) => (errors += chunk))
        await waitFor(app, /Listening/)

        const code = await new Promise((resolve) => {
            app.on('exit', resolve)
            app.kill(signal)
        })
        assert.strictEqual(code, 0, errors)
        assert.doesNotMatch(errors, /not running/)
    })
}

test('сетевая ошибка повторяется, ошибка Telegram и прочие нет', async () => {
    const { withNetworkRetry } = require('../utils')
    const network = Object.assign(new Error('timeout'), { type: 'system', code: 'ETIMEDOUT' })
    let calls = 0
    const ok = await withNetworkRetry(async () => {
        if (++calls < 3) throw network
        return 'sent'
    }, { delayMs: 1 })
    assert.strictEqual(ok, 'sent')
    assert.strictEqual(calls, 3)

    calls = 0
    await assert.rejects(
        withNetworkRetry(async () => {
            calls++
            throw network
        }, { delayMs: 1 })
    )
    assert.strictEqual(calls, 3)

    calls = 0
    const telegramError = Object.assign(new Error('Bad Request'), { response: { error_code: 400 } })
    await assert.rejects(
        withNetworkRetry(async () => {
            calls++
            throw telegramError
        }, { delayMs: 1 })
    )
    assert.strictEqual(calls, 1)
})

test('публикация переживает обрыв соединения с Telegram', async (t) => {
    const env = {
        NODE_ENV: 'production',
        STORAGE: tmpFile('retry.sqlite'),
        TG_TOKEN: '123:test',
        PORT: '38129',
        PUBLISH_TOKEN: 's3cret',
        WEBHOOK_DOMAIN: 'https://example.test',
        PUBLIC_CHANNEL_ID: '-100999',
        STUB_FAIL_SENDS: '1',
    }
    migrate(env)
    const app = start(['-r', './test/stub-telegram.js', 'app.js'], env)
    let log = ''
    app.stdout.on('data', (chunk) => (log += chunk))
    t.after(() => app.kill('SIGKILL'))
    await waitFor(app, /Listening/)

    const response = await fetch('http://127.0.0.1:38129/publish-today-events', {
        headers: { Authorization: 'Bearer s3cret' },
    })
    assert.strictEqual(response.status, 200)
    assert.match(log, /TG sendMessage FAILED ETIMEDOUT/)
    assert.match(log, /TG sendMessage keepAlive=\S+ .*"chat_id":"-100999"/)
    // Соединения не переиспользуются: после ночного простоя мёртвого сокета не будет
    assert.match(log, /TG sendMessage keepAlive=false/)
})

// Команда /help отвечает через ctx.reply, /create — через библиотеку календаря,
// которая не обрабатывает ошибки отправки
for (const [command, port] of [['/help', '38130'], ['/create', '38131']]) {
    test(`обрыв соединения при ответе на ${command} не роняет бота`, async (t) => {
        const env = {
            NODE_ENV: 'production',
            STORAGE: tmpFile('reject.sqlite'),
            TG_TOKEN: '123:test',
            PORT: port,
            WEBHOOK_DOMAIN: 'https://example.test',
            STUB_FAIL_SENDS: '1',
        }
        migrate(env)
        evaluate(
            `require('./db').User.create({ username: 'Test', telegram_id: '42' })
                 .then(() => { console.log('1'); process.exit(0) })`,
            env
        )
        const app = start(['-r', './test/stub-telegram.js', 'app.js'], env)
        let log = ''
        app.stdout.on('data', (chunk) => (log += chunk))
        app.stderr.on('data', (chunk) => (log += chunk))
        t.after(() => app.kill('SIGKILL'))
        await waitFor(app, /TG setWebhook[\s\S]*Listening|Listening[\s\S]*TG setWebhook/)

        const webhookPath = log.match(/https:\/\/example\.test(\/[^"]+)"/)[1]
        const from = { id: 42, is_bot: false, first_name: 'Test' }
        const send = (text, id) =>
            fetch(`http://127.0.0.1:${port}${webhookPath}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    update_id: id,
                    message: {
                        message_id: id,
                        date: 1,
                        from,
                        chat: { id: 42, type: 'private' },
                        text,
                        entities: [{ type: 'bot_command', offset: 0, length: text.length }],
                    },
                }),
            })

        await send(command, 1).catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 500))
        assert.match(log, /TG sendMessage FAILED ETIMEDOUT/)
        assert.strictEqual(app.exitCode, null, `процесс завершился:\n${log}`)

        log = ''
        assert.strictEqual((await send('/help', 2)).status, 200)
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.match(log, /TG sendMessage keepAlive/)
    })
}
