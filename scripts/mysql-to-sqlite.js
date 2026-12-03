// Разовый перенос данных из MySQL (DigitalOcean) в файл SQLite.
// Источник только читается. Сессии не переносятся.
//
//   STORAGE=bot.sqlite NODE_ENV=production npm run db:migrate
//   STORAGE=bot.sqlite NODE_ENV=production SOURCE_DB_PASSWORD=... npm run db:import
//
// SKIP_ORPHANS=1 - пропустить строки, ссылающиеся на удалённые записи.
require('@dotenvx/dotenvx').config()
const fs = require('fs')
const { Sequelize } = require('sequelize')

if (!process.env.STORAGE) {
    console.error('Укажи STORAGE: путь к файлу SQLite, куда переносить данные')
    process.exit(1)
}
if (!process.env.SOURCE_DB_PASSWORD) {
    console.error('Укажи SOURCE_DB_PASSWORD: пароль исходной базы MySQL')
    process.exit(1)
}

const production = require('../config/production.json')
const { sequelize: target, User, Event } = require('../db')
const Participant = target.models.Participant

const source = new Sequelize(
    process.env.SOURCE_DB_NAME || production.DB_NAME,
    process.env.SOURCE_DB_USER || production.DB_USER,
    process.env.SOURCE_DB_PASSWORD,
    {
        dialect: 'mysql',
        host: process.env.SOURCE_DB_HOST || production.DB_HOST,
        port: process.env.SOURCE_DB_PORT || production.DB_PORT,
        dialectOptions:
            process.env.SOURCE_DB_SSL === 'false'
                ? {}
                : { ssl: { ca: fs.readFileSync('./config/ca-certificate.crt') } },
        logging: false,
    }
)

const readAll = async (table) => {
    const [rows] = await source.query(`SELECT * FROM \`${table}\``)
    return rows
}

// Отделяет строки, ссылающиеся на несуществующие записи
const split = (rows, isValid) => ({
    valid: rows.filter(isValid),
    orphans: rows.filter((row) => !isValid(row)),
})

const main = async () => {
    for (const Model of [User, Event, Participant]) {
        if ((await Model.count()) > 0) {
            throw new Error(
                `Целевая база не пуста (${Model.tableName}). Возьми новый файл.`
            )
        }
    }

    const users = await readAll('users')
    const userIds = new Set(users.map((u) => u.id))
    const events = split(await readAll('events'), (e) =>
        userIds.has(e.author_id)
    )
    const eventIds = new Set(events.valid.map((e) => e.id))
    const participants = split(
        await readAll('Participant'),
        (p) => eventIds.has(p.event_id) && userIds.has(p.user_id)
    )

    if (events.orphans.length || participants.orphans.length) {
        const report = [
            ...events.orphans.map(
                (e) => `event ${e.id}: нет автора ${e.author_id}`
            ),
            ...participants.orphans.map(
                (p) => `participant: event ${p.event_id}, user ${p.user_id}`
            ),
        ].join('\n')
        if (process.env.SKIP_ORPHANS !== '1') {
            throw new Error(
                `Есть строки-сироты, ничего не записано:\n${report}\n` +
                    'Чтобы пропустить их, запусти с SKIP_ORPHANS=1'
            )
        }
        console.warn(`Пропускаю строки-сироты:\n${report}`)
    }

    const plan = [
        [User, users],
        [Event, events.valid],
        [Participant, participants.valid],
    ]
    await target.transaction(async (transaction) => {
        for (const [Model, rows] of plan) {
            // silent: сохраняет исходные updatedAt
            await Model.bulkCreate(rows, { transaction, silent: true })
            const written = await Model.count({ transaction })
            if (written !== rows.length) {
                throw new Error(
                    `${Model.tableName}: записано ${written} из ${rows.length}`
                )
            }
            console.log(`${Model.tableName}: ${written}`)
        }
    })
    console.log(`Готово: ${process.env.STORAGE}`)
}

main()
    .then(async () => {
        await source.close()
        await target.close()
    })
    .catch((error) => {
        console.error(error.message)
        process.exit(1)
    })
