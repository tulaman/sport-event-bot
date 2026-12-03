const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const { tmpFile, run, evaluate, migrate } = require('./helpers')

const sqliteEnv = () => ({
    NODE_ENV: 'production',
    STORAGE: tmpFile('schema.sqlite'),
})

const TABLES = `const { sequelize } = require('./db');
(async () => {
    const tables = await sequelize.getQueryInterface().showAllTables()
    console.log(JSON.stringify(tables.filter((t) => /particip/i.test(t))))
    process.exit(0)
})()`

// Добавляет одного участника дважды в обход проверок приложения
const DUPLICATE = `const { sequelize, Event, User } = require('./db');
(async () => {
    const user = await User.create({ username: 'a', telegram_id: '1' })
    const event = await Event.create({ date: new Date(), time: '07:00', type: 'run', location: 'park', author_id: user.id })
    const sql = 'INSERT INTO Participant (event_id, user_id, createdAt, updatedAt) VALUES (?, ?, ?, ?)'
    const row = { replacements: [event.id, user.id, new Date(), new Date()], logging: false }
    await sequelize.query(sql, row)
    const second = await sequelize.query(sql, row).then(() => 'inserted', () => 'rejected')
    console.log(JSON.stringify(second))
    process.exit(0)
})()`

// База, созданная sequelize.sync(), а не миграциями - как боевая MySQL
const syncSchema = (env, { activityFields }) =>
    evaluate(
        `const { Sequelize, DataTypes } = require('sequelize');
         const s = new Sequelize({ dialect: 'sqlite', storage: process.env.STORAGE, logging: false })
         const fields = { username: DataTypes.STRING, nickname: DataTypes.STRING, telegram_id: DataTypes.STRING }
         if (${activityFields}) Object.assign(fields, {
             last_message_date: DataTypes.DATE, last_reaction_date: DataTypes.DATE,
             last_bot_activity_date: DataTypes.DATE, is_active: DataTypes.BOOLEAN,
             is_exempt_from_activity_check: DataTypes.BOOLEAN })
         const User = s.define('user', fields)
         const Event = s.define('event', { date: DataTypes.DATE, time: DataTypes.TIME, type: DataTypes.STRING, location: DataTypes.STRING, author_id: DataTypes.INTEGER })
         Event.belongsToMany(User, { through: 'Participant', foreignKey: 'event_id' })
         User.belongsToMany(Event, { through: 'Participant', foreignKey: 'user_id' })
         s.sync().then(() => { console.log('true'); process.exit(0) })`,
        env
    )

test('на базе из миграций участник не добавляется дважды', () => {
    const env = sqliteEnv()
    migrate(env)
    assert.deepStrictEqual(evaluate(TABLES, env), ['Participant'])
    assert.strictEqual(evaluate(DUPLICATE, env), 'rejected')
})

for (const activityFields of [true, false]) {
    test(`миграции проходят по уже созданной базе (поля активности: ${activityFields})`, () => {
        const env = sqliteEnv()
        syncSchema(env, { activityFields })
        migrate(env)
        assert.deepStrictEqual(evaluate(TABLES, env), ['Participant'])
        assert.strictEqual(evaluate(DUPLICATE, env), 'rejected')
    })
}

const swap = (env) => run(['scripts/swap-db.js'], env)

const withUser = (env, name) => {
    migrate(env)
    evaluate(
        `const { User } = require('./db');
         User.create({ username: '${name}', telegram_id: '1' }).then(() => { console.log('true'); process.exit(0) })`,
        env
    )
}

const userName = (env) =>
    evaluate(
        `const { User } = require('./db');
         User.findOne().then((u) => { console.log(JSON.stringify(u.username)); process.exit(0) })`,
        env
    )

test('загруженная база подменяет рабочую при старте, прежняя сохраняется', () => {
    const env = sqliteEnv()
    withUser(env, 'old')
    const incoming = { ...env, STORAGE: `${env.STORAGE}.incoming` }
    withUser(incoming, 'new')
    fs.writeFileSync(`${env.STORAGE}-journal`, 'stale')

    const result = swap(env)
    assert.strictEqual(result.status, 0, result.stderr)
    assert.strictEqual(userName(env), 'new')
    assert.ok(!fs.existsSync(incoming.STORAGE))
    assert.ok(!fs.existsSync(`${env.STORAGE}-journal`))
    assert.strictEqual(
        userName({ ...env, STORAGE: `${env.STORAGE}.previous` }),
        'old'
    )
})

test('повреждённая загрузка не трогает рабочую базу', () => {
    const env = sqliteEnv()
    withUser(env, 'old')
    fs.writeFileSync(`${env.STORAGE}.incoming`, 'обрезанный файл'.repeat(100))
    const result = swap(env)
    assert.notStrictEqual(result.status, 0)
    assert.strictEqual(userName(env), 'old')
})

test('без загруженного файла подмена ничего не делает', () => {
    const env = sqliteEnv()
    withUser(env, 'old')
    assert.strictEqual(swap(env).status, 0)
    assert.strictEqual(userName(env), 'old')
})

for (const [label, prepare] of [
    ['пустой файл', (file) => fs.writeFileSync(file, '')],
    ['схема без данных', (file, env) => migrate({ ...env, STORAGE: file })],
]) {
    test(`вместо данных загружен ${label}: рабочая база не тронута`, () => {
        const env = sqliteEnv()
        withUser(env, 'old')
        prepare(`${env.STORAGE}.incoming`, env)
        const result = swap(env)
        assert.notStrictEqual(result.status, 0)
        assert.strictEqual(userName(env), 'old')
    })
}
