require('@dotenvx/dotenvx').config()
const config = require('./index')
const fs = require('fs')

// STORAGE в production означает SQLite (Railway), без него - прежний MySQL в DO
const mysqlProduction = () => ({
  username: config.DB_USER,
  password: process.env.DB_PASSWORD,
  database: config.DB_NAME,
  host: config.DB_HOST,
  port: config.DB_PORT,
  dialect: 'mysql',
  dialectOptions: {
    ssl: {
      ca: fs.readFileSync('./config/ca-certificate.crt')
    }
  },
  logging: false
});

module.exports = {
  development: {
    dialect: 'sqlite',
    storage: process.env.STORAGE || 'db.sqlite',
    logging: console.log
  },
  production: process.env.STORAGE
    ? { dialect: 'sqlite', storage: process.env.STORAGE, logging: false }
    : mysqlProduction()
};
