const { timingSafeEqual } = require('crypto')

function formatDate(date) {
    // Опции для форматирования даты
    const options = { weekday: 'long', day: 'numeric', month: 'long' };

    // Форматируем дату
    const formattedDate = date.toLocaleDateString('ru-RU', options);

    // Извлекаем нужные части и приводим первую букву дня недели к заглавной
    const [weekday, dayMonth] = formattedDate.split(', ');
    const capitalizedWeekday = weekday.charAt(0).toUpperCase() + weekday.slice(1);

    return `${capitalizedWeekday} (${dayMonth})`;
}

function formatTime(time) {
    // Время в формате "HH:mm:ss" или "HH:mm" должно быть преобразовано в "HH:mm"
    // Так как это всего лишь строка, достаточно взять только первые 5 символов
    return time.slice(0, 5)
}

// required = false: без токена эндпоинт открыт (прежнее поведение для установок с MySQL)
function isPublishAuthorized(authorizationHeader, token, { required = false } = {}) {
    if (!token) return !required
    const expected = Buffer.from(`Bearer ${token}`)
    const given = Buffer.from(authorizationHeader || '')
    return given.length === expected.length && timingSafeEqual(given, expected)
}

// Повторяет вызов при сетевой ошибке (соединение не установлено или оборвано).
// Ответы Telegram с ошибкой не повторяются: запрос до него дошёл.
async function withNetworkRetry(fn, { attempts = 3, delayMs = 2000 } = {}) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn()
        } catch (error) {
            if (error.type !== 'system' || attempt >= attempts) throw error
            console.warn(`Сетевая ошибка ${error.code}, попытка ${attempt + 1} из ${attempts}`)
            await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
    }
}

// Включает повтор для всех запросов клиента Telegram, в том числе из библиотек
function retryTelegramCalls(telegram) {
    const callApi = telegram.callApi.bind(telegram)
    telegram.callApi = (...args) => withNetworkRetry(() => callApi(...args))
}

module.exports = {
    formatDate,
    formatTime,
    isPublishAuthorized,
    withNetworkRetry,
    retryTelegramCalls,
}