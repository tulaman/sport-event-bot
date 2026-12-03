// Нужен MySQL: TEST_MYSQL_PORT и TEST_MYSQL_PASSWORD (root). Без них тест пропускается.
//   docker run --rm -d -p 33307:3306 -e MYSQL_ROOT_PASSWORD=test -e MYSQL_DATABASE=botsrc mysql:8
//   TEST_MYSQL_PORT=33307 TEST_MYSQL_PASSWORD=test npm test
const { test } = require('node:test')
const assert = require('node:assert')
const { Sequelize } = require('sequelize')
const { tmpFile, run, evaluate, migrate } = require('./helpers')

const port = process.env.TEST_MYSQL_PORT
const password = process.env.TEST_MYSQL_PASSWORD

const seed = async () => {
    const mysql = new Sequelize('botsrc', 'root', password, {
        dialect: 'mysql',
        host: '127.0.0.1',
        port,
        logging: false,
    })
    const qi = mysql.getQueryInterface()
    await mysql.query('SET FOREIGN_KEY_CHECKS = 0')
    await qi.dropAllTables()
    await mysql.query('SET FOREIGN_KEY_CHECKS = 1')
    for (const name of [
        '20240101000000-create-initial-schema',
        '20240717000000-add-activity-fields-to-users',
        '20261203000000-rename-participants-table',
    ]) {
        await require(`../migrations/${name}`).up(qi, Sequelize)
    }
    const stamps = {
        createdAt: new Date('2025-03-01T10:11:12Z'),
        updatedAt: new Date('2025-04-02T13:14:15Z'),
    }
    await qi.bulkInsert('users', [
        { id: 5, username: 'Илья 🏃', nickname: 'ilya', telegram_id: '100', is_active: false, is_exempt_from_activity_check: true, ...stamps },
        { id: 9, username: 'Мария', nickname: null, telegram_id: '200', is_active: true, is_exempt_from_activity_check: false, ...stamps },
    ])
    await qi.bulkInsert('events', [
        { id: 42, date: new Date('2026-12-10T00:00:00Z'), time: '07:30:00', type: 'Бег', location: 'Парк', distance: '10 км', pace: null, additional_info: "Кавычки ' и перенос\nстроки", author_id: 5, ...stamps },
    ])
    await qi.bulkInsert('Participant', [{ event_id: 42, user_id: 9, ...stamps }])
    await qi.bulkInsert('sessions', [{ user_id: '100', json: '{}', ...stamps }])
    return mysql
}

// Старая схема: её создал sync(), полей активности в ней ещё нет
const seedSyncSchema = async (mysql) => {
    await mysql.query('SET FOREIGN_KEY_CHECKS = 0')
    await mysql.getQueryInterface().dropAllTables()
    await mysql.query('SET FOREIGN_KEY_CHECKS = 1')
    const User = mysql.define('user', {
        nickname: Sequelize.STRING,
        username: Sequelize.STRING,
        telegram_id: Sequelize.STRING,
    })
    const Event = mysql.define('event', {
        date: Sequelize.DATE,
        time: Sequelize.TIME,
        type: Sequelize.STRING,
        location: Sequelize.STRING,
        distance: Sequelize.STRING,
        pace: Sequelize.STRING,
        additional_info: Sequelize.TEXT,
        author_id: Sequelize.INTEGER,
    })
    User.hasMany(Event, { foreignKey: 'author_id' })
    Event.belongsToMany(User, { through: 'Participant', foreignKey: 'event_id' })
    User.belongsToMany(Event, { through: 'Participant', foreignKey: 'user_id' })
    await mysql.sync()
    await User.create({ id: 5, username: 'Илья', telegram_id: '100' })
    await User.create({ id: 9, username: 'Мария', telegram_id: '200' })
    const event = await Event.create({ id: 42, date: new Date('2026-12-10T00:00:00Z'), time: '07:30', type: 'Бег', location: 'Парк', author_id: 5 })
    await mysql.query('INSERT INTO Participant (event_id, user_id, createdAt, updatedAt) VALUES (?, 9, NOW(), NOW())', { replacements: [event.id] })
}

const READ = `
const { sequelize, Event, User } = require('./db');
(async () => {
    const users = await User.findAll({ order: [['id', 'ASC']] })
    const event = await Event.findByPk(42)
    const participants = await event.getParticipants()
    const [[{ n: sessions }]] = await sequelize.query('SELECT COUNT(*) AS n FROM sessions')
    const created = await User.create({ username: 'new', telegram_id: '300' })
    console.log(JSON.stringify({
        users: users.map((u) => [u.id, u.username, u.nickname, u.is_active, u.is_exempt_from_activity_check, u.createdAt, u.updatedAt]),
        event: [event.date, event.time, event.additional_info, event.author_id],
        participants: participants.map((p) => p.id),
        sessions,
        newId: created.id,
    }))
    process.exit(0)
})()`

const environment = () => {
    const target = {
        NODE_ENV: 'production',
        STORAGE: tmpFile('import.sqlite'),
    }
    migrate(target)
    return {
        ...target,
        SOURCE_DB_HOST: '127.0.0.1',
        SOURCE_DB_PORT: port,
        SOURCE_DB_USER: 'root',
        SOURCE_DB_NAME: 'botsrc',
        SOURCE_DB_PASSWORD: password,
        SOURCE_DB_SSL: 'false',
    }
}

test('перенос из MySQL в SQLite', { skip: !port }, async (t) => {
    const mysql = await seed()
    t.after(() => mysql.close())
    const env = environment()

    await t.test('сохраняет данные, id и даты, сессии не переносит', () => {
        const result = run(['scripts/mysql-to-sqlite.js'], env)
        assert.strictEqual(result.status, 0, result.stdout + result.stderr)
        const data = evaluate(READ, env)
        const created = '2025-03-01T10:11:12.000Z'
        const updated = '2025-04-02T13:14:15.000Z'
        assert.deepStrictEqual(data.users, [
            [5, 'Илья 🏃', 'ilya', false, true, created, updated],
            [9, 'Мария', null, true, false, created, updated],
        ])
        assert.deepStrictEqual(data.event, [
            '2026-12-10T00:00:00.000Z',
            '07:30:00',
            "Кавычки ' и перенос\nстроки",
            5,
        ])
        assert.deepStrictEqual(data.participants, [9])
        assert.strictEqual(data.sessions, 0)
        assert.strictEqual(data.newId, 10)
    })

    await t.test('переносит базу, созданную sync() без полей активности', async () => {
        await seedSyncSchema(mysql)
        const old = environment()
        const result = run(['scripts/mysql-to-sqlite.js'], old)
        assert.strictEqual(result.status, 0, result.stdout + result.stderr)
        const data = evaluate(READ, old)
        assert.deepStrictEqual(
            data.users.map((u) => u.slice(0, 5)),
            [
                [5, 'Илья', null, true, false],
                [9, 'Мария', null, true, false],
            ]
        )
        assert.deepStrictEqual(data.participants, [9])
        await (await seed()).close()
    })

    await t.test('отказывается писать в непустую базу', () => {
        const result = run(['scripts/mysql-to-sqlite.js'], env)
        assert.notStrictEqual(result.status, 0)
        assert.match(result.stderr, /не пуста/)
    })

    await t.test('строки-сироты пропускает только с SKIP_ORPHANS=1', async () => {
        await mysql.transaction(async (transaction) => {
            await mysql.query('SET FOREIGN_KEY_CHECKS = 0', { transaction })
            await mysql.query(
                'INSERT INTO Participant (event_id, user_id, createdAt, updatedAt) VALUES (42, 777, NOW(), NOW())',
                { transaction }
            )
            await mysql.query('SET FOREIGN_KEY_CHECKS = 1', { transaction })
        })
        const orphanEnv = environment()
        const refused = run(['scripts/mysql-to-sqlite.js'], orphanEnv)
        assert.notStrictEqual(refused.status, 0)
        assert.match(refused.stderr, /777/)

        const skipped = run(['scripts/mysql-to-sqlite.js'], {
            ...orphanEnv,
            SKIP_ORPHANS: '1',
        })
        assert.strictEqual(skipped.status, 0, skipped.stdout + skipped.stderr)
        assert.deepStrictEqual(evaluate(READ, orphanEnv).participants, [9])
    })
})
