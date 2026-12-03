// Режим обслуживания (MAINTENANCE=1): сервис запущен, но бот и база не тронуты.
// Нужен, чтобы работали команды `railway volume files`: им требуется активный деплой.
// Telegram получает 503 и оставляет сообщения в очереди.
const http = require('http')

const port = process.env.PORT || 8080

http.createServer((req, res) => {
    res.statusCode = req.url === '/about' ? 200 : 503
    res.end()
}).listen(port, () => console.log(`Режим обслуживания, порт ${port}`))

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => process.exit(0))
}
