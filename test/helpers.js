const { spawnSync, spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROOT = path.join(__dirname, '..')

// Пустые TG_API_* не дают dotenvx подставить значения из локального .env
const baseEnv = (extra) => ({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TG_API_ID: '',
    TG_API_HASH: '',
    TG_STRING_SESSION: '',
    ...extra,
})

const tmpFile = (name) =>
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-test-')), name)

const run = (args, env) =>
    spawnSync(process.execPath, args, {
        cwd: ROOT,
        env: baseEnv(env),
        encoding: 'utf8',
        timeout: 60000,
    })

// Выполняет код в отдельном процессе и возвращает JSON из последней строки
const evaluate = (code, env) => {
    const result = run(['-e', code], env)
    if (result.status !== 0) {
        throw new Error(`exit ${result.status}: ${result.stderr}`)
    }
    return JSON.parse(result.stdout.trim().split('\n').pop())
}

const migrate = (env) => {
    const result = run(['node_modules/.bin/sequelize-cli', 'db:migrate'], env)
    if (result.status !== 0) {
        throw new Error(`migrate failed: ${result.stdout}${result.stderr}`)
    }
}

const start = (args, env) =>
    spawn(process.execPath, args, { cwd: ROOT, env: baseEnv(env) })

// Отдельная группа процессов: npm запускает дочерние, убивать нужно всех
const startScript = (name, env) =>
    spawn('npm', ['run', name], {
        cwd: ROOT,
        env: baseEnv(env),
        detached: true,
    })

const waitFor = (child, pattern) =>
    new Promise((resolve, reject) => {
        let output = ''
        const timer = setTimeout(
            () => reject(new Error(`timeout:\n${output}`)),
            30000
        )
        const onData = (chunk) => {
            output += chunk
            if (pattern.test(output)) {
                clearTimeout(timer)
                resolve()
            }
        }
        child.stdout.on('data', onData)
        child.stderr.on('data', onData)
        child.on('exit', (code) => {
            clearTimeout(timer)
            reject(new Error(`exit ${code}:\n${output}`))
        })
    })

module.exports = { ROOT, tmpFile, run, evaluate, migrate, start, startScript, waitFor }
