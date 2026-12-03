// Подменяет базу загруженным на volume файлом <STORAGE>.incoming.
// Выполняется при старте, до открытия базы приложением: поверх открытого
// файла ничего не пишется. Прежняя база остаётся в <STORAGE>.previous.
const fs = require('fs')
const sqlite3 = require('sqlite3')

const storage = process.env.STORAGE
const incoming = storage && `${storage}.incoming`

const query = (db, sql) =>
    new Promise((resolve, reject) => {
        db.get(sql, (error, row) => (error ? reject(error) : resolve(row)))
    })

// Целостности мало: пустой файл и база с одной схемой тоже проходят quick_check,
// а так выглядит результат упавшего импорта
const check = async (file) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY)
    try {
        const { quick_check } = await query(db, 'PRAGMA quick_check')
        if (quick_check !== 'ok') throw new Error(quick_check)
        const { users } = await query(db, 'SELECT COUNT(*) AS users FROM users')
        if (!users) throw new Error('в базе нет пользователей')
    } finally {
        db.close()
    }
}

const move = (from, to) => {
    if (fs.existsSync(from)) fs.renameSync(from, to)
}

const main = async () => {
    if (!incoming || !fs.existsSync(incoming)) return
    await check(incoming)
    const previous = `${storage}.previous`
    fs.rmSync(previous, { force: true })
    fs.rmSync(`${previous}-journal`, { force: true })
    // Журнал относится к старой базе: рядом с новой он бы её испортил
    move(`${storage}-journal`, `${previous}-journal`)
    move(storage, previous)
    fs.renameSync(incoming, storage)
    console.log(`База заменена загруженной, прежняя: ${previous}`)
}

main().catch((error) => {
    console.error(`Файл ${incoming} не годится, база не тронута: ${error.message}`)
    process.exit(1)
})
