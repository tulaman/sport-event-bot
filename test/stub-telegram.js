// Подменяет вызовы Telegram API: тесты не ходят в сеть.
// STUB_FAIL_SENDS=N: первые N вызовов sendMessage падают с сетевой ошибкой ETIMEDOUT.
const { Telegram } = require('telegraf')

let failures = Number(process.env.STUB_FAIL_SENDS || 0)

Telegram.prototype.callApi = async function (method, payload) {
    if (method === 'sendMessage' && failures > 0) {
        failures--
        const error = new Error('request to https://api.telegram.org failed, reason: ')
        Object.assign(error, { name: 'FetchError', type: 'system', code: 'ETIMEDOUT', errno: 'ETIMEDOUT' })
        process.stdout.write(`TG ${method} FAILED ETIMEDOUT\n`)
        throw error
    }
    const keepAlive = this.options.agent && this.options.agent.keepAlive
    process.stdout.write(`TG ${method} keepAlive=${keepAlive} ${JSON.stringify(payload || {})}\n`)
    return true
}
