const fs = require('fs')
const path = require('path')
const yaml = require('js-yaml')

// Determine the environment, default to 'default' if NODE_ENV is not set
const environment = process.env.NODE_ENV || 'default'
console.log(`* Current environment: ${environment}`)

// Load the default configuration
const defaultConfig = require('./default.json')
const { log } = require('console')

// Try to load the environment-specific configuration
let envConfig = {};
const envConfigPath = path.join(__dirname, `${environment}.json`)
if (fs.existsSync(envConfigPath)) {
    envConfig = require(envConfigPath)
}

// Merge the default configuration with the environment-specific configuration
const finalConfig = { ...defaultConfig, ...envConfig }

// Loading application-specific YAML configuration
try {
    finalConfig.messages = yaml.load(fs.readFileSync('config/messages.yml', 'utf8'))
} catch (error) {
    console.error('Error loading YAML configuration files:', error)
}

// Переопределения из окружения: домен Railway и тестовый бот/канал на время проверки
const webhookDomain = process.env.WEBHOOK_DOMAIN ||
    (process.env.RAILWAY_PUBLIC_DOMAIN && `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`)
if (webhookDomain) finalConfig.WEBHOOK_DOMAIN = webhookDomain
if (process.env.PUBLIC_CHANNEL_ID) finalConfig.public_channel_id = process.env.PUBLIC_CHANNEL_ID
if (process.env.BOT_USERNAME) finalConfig.BOT_USERNAME = process.env.BOT_USERNAME

module.exports = finalConfig;