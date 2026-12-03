const { Sequelize, DataTypes } = require('sequelize')
const config = require('./config')
const fs = require('fs')
const { formatTime } = require('./utils')

const STORAGE = process.env.STORAGE

// MySQL только в production без STORAGE (приложение в DO), иначе SQLite
const sequelize = process.env.NODE_ENV === "production" && !STORAGE ?
    new Sequelize(config.DB_NAME, config.DB_USER, process.env.DB_PASSWORD, {
        dialect: 'mysql',
        host: config.DB_HOST,
        port: config.DB_PORT,
        dialectOptions: {
            ssl: {
                // Путь к файлу CA сертификата
                ca: fs.readFileSync('./config/ca-certificate.crt')
            }
        }
    }) :
    new Sequelize({
        dialect: 'sqlite',
        storage: STORAGE || ':memory:',
        logging: process.env.NODE_ENV === 'production' ? false : console.log
    })


// define the database
const Session = sequelize.define(
    'session',
    {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true
        },
        user_id: {
            type: DataTypes.STRING,
            allowNull: false
        },
        json: {
            type: DataTypes.TEXT,
            allowNull: true
        }
    }
)

const Event = sequelize.define(
    'event',
    {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true
        },
        date: {
            type: DataTypes.DATE,
            allowNull: false
        },
        time: {
            type: DataTypes.TIME,
            allowNull: false
        },
        type: {
            type: DataTypes.STRING,
            allowNull: false
        },
        location: {
            type: DataTypes.STRING,
            allowNull: false
        },
        distance: {
            type: DataTypes.STRING,
            allowNull: true
        },
        pace: {
            type: DataTypes.STRING,
            allowNull: true
        },
        additional_info: {
            type: DataTypes.TEXT,
            allowNull: true
        },
        author_id: {
            type: DataTypes.INTEGER,
            allowNull: false
        },
        formatted_time: {
            type: DataTypes.VIRTUAL,
            get() {
                // Форматирование времени в формат "HH:mm"
                return formatTime(this.time)
            }
        }
    }
)

const User = sequelize.define(
    'user',
    {
        id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true
        },
        nickname: {
            type: DataTypes.STRING,
            allowNull: true
        },
        username: {
            type: DataTypes.STRING,
            allowNull: false
        },
        telegram_id: {
            type: DataTypes.STRING,
            allowNull: false
        },
        last_message_date: {
            type: DataTypes.DATE,
            allowNull: true
        },
        last_reaction_date: {
            type: DataTypes.DATE,
            allowNull: true
        },
        last_bot_activity_date: {
            type: DataTypes.DATE,
            allowNull: true
        },
        is_active: {
            type: DataTypes.BOOLEAN,
            defaultValue: true
        },
        is_exempt_from_activity_check: {
            type: DataTypes.BOOLEAN,
            defaultValue: false
        }
    }
)



User.hasMany(Event, { foreignKey: 'author_id' })
Event.belongsTo(User, { foreignKey: 'author_id', as: 'author' })
Event.belongsToMany(User, { through: 'Participant', foreignKey: 'event_id', as: 'participants' })
User.belongsToMany(Event, { through: 'Participant', foreignKey: 'user_id', as: 'events_as_participant' })

const connect = async () => {
    try {
        await sequelize.authenticate()
        console.log('Connection has been established successfully.')

        // Auto-sync only in development
        if (process.env.NODE_ENV === 'development') {
            await sequelize.sync({ alter: true })
        }
        console.log('All models were synchronized successfully.')
    } catch (error) {
        console.error('Unable to connect to the database:', error)
    }
}

connect()


// Function to load session data from the database
const loadSessionFromDatabase = async (userId) => {
    const [session_obj, created] = await Session.findOrCreate({
        where: { user_id: userId },
        defaults: {
            user_id: userId,
            json: '{}'
        },
    })
    return JSON.parse(session_obj.json)
}

// Function to save session data to the database
const saveSessionToDatabase = async (userId, session) => {
    await Session.update(
        { json: JSON.stringify(session) },
        { where: { user_id: userId } }
    )
}

module.exports = { sequelize, loadSessionFromDatabase, saveSessionToDatabase, Event, User }