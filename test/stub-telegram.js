// Подменяет вызовы Telegram API: тесты не ходят в сеть
const { Telegram } = require('telegraf')

Telegram.prototype.callApi = async function (method, payload) {
    process.stdout.write(`TG ${method} ${JSON.stringify(payload || {})}\n`)
    return true
}
