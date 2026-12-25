const { describe, test } = require('node:test')
const assert = require('node:assert')
const { tmpFile, evaluate, migrate, start, waitFor } = require('./helpers')

const launch = (t, extra) => {
    const env = {
        NODE_ENV: 'production',
        STORAGE: tmpFile('network.sqlite'),
        TG_TOKEN: '123:test',
        WEBHOOK_DOMAIN: 'https://example.test',
        ...extra,
    }
    migrate(env)
    evaluate(
        `require('./db').User.create({ username: 'Test', telegram_id: '42' })
             .then(() => { console.log('1'); process.exit(0) })`,
        env
    )
    const app = start(['-r', './test/stub-telegram.js', 'app.js'], env)
    t.after(() => app.kill('SIGKILL'))
    const bot = { app, log: '' }
    app.stdout.on('data', (chunk) => (bot.log += chunk))
    app.stderr.on('data', (chunk) => (bot.log += chunk))
    return bot
}

const sendCommand = (bot, port, text, id) => {
    const path = bot.log.match(/https:\/\/example\.test(\/[^"]+)"/)[1]
    return fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            update_id: id,
            message: {
                message_id: id,
                date: 1,
                from: { id: 42, is_bot: false, first_name: 'Test' },
                chat: { id: 42, type: 'private' },
                text,
                entities: [{ type: 'bot_command', offset: 0, length: text.length }],
            },
        }),
    })
}

const until = async (check, message) => {
    const deadline = Date.now() + 15000
    while (!check()) {
        if (Date.now() > deadline) assert.fail(message())
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
}

const READY = /TG setWebhook keep[\s\S]*Listening|Listening[\s\S]*TG setWebhook keep/
const FAILED = /TG sendMessage FAILED/g
const SENT = /TG sendMessage keepAlive=false family=4/g
const count = (bot, pattern) => (bot.log.match(pattern) || []).length

describe('обрыв связи с Telegram', { concurrency: true }, () => {
    // /help отвечает через ctx.reply, /create — через библиотеку календаря
    for (const [command, port] of [['/help', '38130'], ['/create', '38131']]) {
        test(`ответ на ${command} отправляется повторно, бот не падает`, async (t) => {
            // 3 неудачи исчерпывают попытки первой команды, 4-я достаётся второй
            const bot = launch(t, { PORT: port, STUB_FAIL_SENDS: '4' })
            await waitFor(bot.app, READY)

            await sendCommand(bot, port, command, 1)
            await until(() => count(bot, FAILED) === 3, () => bot.log)
            await new Promise((resolve) => setTimeout(resolve, 300))
            assert.strictEqual(bot.app.exitCode, null, bot.log)
            assert.strictEqual(count(bot, SENT), 0, 'не больше трёх попыток')

            await sendCommand(bot, port, command, 2)
            await until(() => count(bot, SENT) === 1, () => bot.log)
            assert.strictEqual(count(bot, FAILED), 4)
        })
    }

    for (const [method, port] of [['setWebhook', '38132'], ['getMe', '38133']]) {
        test(`${method}: один обрыв при запуске не мешает боту отвечать`, async (t) => {
            const bot = launch(t, { PORT: port, STUB_FAIL_METHOD: method, STUB_FAIL_SENDS: '1' })
            await waitFor(bot.app, READY)
            await sendCommand(bot, port, '/help', 1)
            await until(() => count(bot, SENT) === 1, () => bot.log)
        })
    }

    test('вебхук не установлен: процесс завершается для перезапуска', async (t) => {
        const bot = launch(t, { PORT: '38134', STUB_FAIL_METHOD: 'setWebhook', STUB_FAIL_SENDS: '3' })
        await until(() => bot.app.exitCode !== null, () => bot.log)
        assert.strictEqual(bot.app.exitCode, 1)
        assert.match(bot.log, /Webhook setup failed/)
    })
})
