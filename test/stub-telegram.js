// Подменяет вызовы Telegram API: тесты не ходят в сеть.
// STUB_FAIL_SENDS=N: первые N вызовов sendMessage (или STUB_FAIL_METHOD)
// падают с сетевой ошибкой ETIMEDOUT.
const { Telegram } = require('telegraf')

const failMethod = process.env.STUB_FAIL_METHOD || 'sendMessage'
let failures = Number(process.env.STUB_FAIL_SENDS || 0)

Telegram.prototype.callApi = async function (method, payload) {
    if (method === failMethod && failures > 0) {
        failures--
        const error = new Error('request to https://api.telegram.org failed, reason: ')
        Object.assign(error, { name: 'FetchError', type: 'system', code: 'ETIMEDOUT', errno: 'ETIMEDOUT' })
        process.stdout.write(`TG ${method} FAILED ETIMEDOUT\n`)
        throw error
    }
    const { keepAlive, options = {} } = this.options.agent || {}
    process.stdout.write(`TG ${method} keepAlive=${keepAlive} family=${options.family} ${JSON.stringify(payload || {})}\n`)
    return true
}
