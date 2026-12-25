require('@dotenvx/dotenvx').config()
const config = require('./config')
const { Telegraf, Markup } = require('telegraf')
const express = require('express')
const https = require('https')
const { message } = require('telegraf/filters')
const {
    db,
    loadSessionFromDatabase,
    saveSessionToDatabase,
    Event,
    User,
} = require('./db')
const { formatDate, isPublishAuthorized, retryTelegramCalls } = require('./utils')
const { updateUserLastBotActivity } = require('./activity_monitor')
const mustache = require('mustache')
const sequelize = require('sequelize')
const Op = sequelize.Op
const Calendar = require('telegram-inline-calendar')
const dayjs = require('dayjs')

// Без keep-alive: соединение, простоявшее ночь, могло оборваться в сети,
// и утренний запрос к Telegram падал с ETIMEDOUT.
// family: 4 — иначе Node даёт IPv4 только 250 мс и переключается на IPv6,
// которого на Railway нет: медленное соединение сразу падало с ETIMEDOUT
const bot = new Telegraf(process.env.TG_TOKEN, {
    telegram: { agent: new https.Agent({ keepAlive: false, family: 4 }) },
})
retryTelegramCalls(bot.telegram)

bot.telegram.setMyCommands(
    [
        { command: 'create', description: 'Создать новое мероприятие' },
        { command: 'find', description: 'Найти мероприятия' },
        { command: 'my_events', description: 'Мои мероприятия' },
        {
            command: 'announcement',
            description: 'Опубликовать анонс мероприятий (только для админов)',
        },
    ],
    { scope: { type: 'all_private_chats' } } // Видимость команд только в приватных чатах
)

// Create separate calendars for different purposes
const createEventCalendar = new Calendar(bot, {
    date_format: 'YYYY-MM-DD',
    language: 'ru',
    bot_api: 'telegraf',
    start_week_day: 1,
    start_date: new Date(),
})

const findEventCalendar = new Calendar(bot, {
    date_format: 'YYYY-MM-DD',
    language: 'ru',
    bot_api: 'telegraf',
    start_week_day: 1,
    start_date: new Date(),
    stop_date: dayjs().add(6, 'months').toDate(),
    lock_date: true,
})

// Button labels
const BUTTON_LABELS = config.button_labels

// Middleware to catch errors
bot.catch((err, ctx) => {
    console.error(`❌ Error occured for ${ctx.updateType}`, err)
    if (
        err.code === 403 &&
        err.description === 'Forbidden: bot was blocked by the user'
    ) {
        console.log(`🛜 bot was blocked by the user: ${ctx.chat.id}`)
        removeUser(ctx.chat.id)
    }
})

// Telegraf создаёт для каждого обновления отдельный клиент
bot.use((ctx, next) => {
    retryTelegramCalls(ctx.telegram)
    return next()
})

bot.use(async (ctx, next) => {
    const userId = ctx.from?.id.toString()
    let user
    if (userId) {
        ctx.session = await loadSessionFromDatabase(userId)
        user = await User.findOne({ where: { telegram_id: userId } })
        ctx.user = user
    }

    await next()
    // This next line will only run after all other middlewares and handlers are done

    await saveSessionToDatabase(userId, ctx.session)
})

// Start command
bot.start(async (ctx) => {
    const userId = `${ctx.from.id}`
    const [user, created] = await User.findOrCreate({
        where: { telegram_id: userId },
        defaults: {
            telegram_id: userId,
            username: ctx.from.first_name,
            nickname: ctx.from.username,
        },
    })
    ctx.user = user
    await ctx.reply(config.messages.start)
})

// Help command
bot.command('help', async (ctx) => {
    await ctx.reply(config.messages.start)
})

// Commands to interact with the bot
// - Create a new run
bot.command('create', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }
    ctx.session.state = 'choose_date'
    ctx.session.new_event = { author_id: ctx.user.id }
    ctx.session.calendar_type = 'create'
    createEventCalendar.startNavCalendar(ctx.message)
})

// - Find runs for today, this week, this month
bot.command('find', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }
    const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback(BUTTON_LABELS.find_today, 'find_today')],
        [Markup.button.callback(BUTTON_LABELS.find_tomorrow, 'find_tomorrow')],
        [Markup.button.callback(BUTTON_LABELS.find_week, 'find_week')],
        [Markup.button.callback(BUTTON_LABELS.find_all, 'find_all')],
    ])
    await ctx.reply('Показать мероприятия', keyboard)
})

bot.command('my_events', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }
    await ctx.replyWithHTML(
        config.messages.choose_category,
        Markup.inlineKeyboard([
            [Markup.button.callback(config.messages.i_m_author, 'imauthor')],
            [
                Markup.button.callback(
                    config.messages.i_m_participant,
                    'imparticipant'
                ),
            ],
        ])
    )
})

// Bot command handler
bot.command('announcement', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }

    // Check if user is admin
    if (!config.admin_ids?.includes(ctx.from.id)) {
        await ctx.reply('У вас нет прав для выполнения этой команды')
        return
    }

    await publishEventsToChannel(async (result) => {
        if (!result.success) {
            return ctx.reply(result.error)
        }
        return ctx.reply(result.message)
    })
})

// Admin command to view inactive users
bot.command('inactive', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }

    // Check if user is admin
    if (!config.admin_ids?.includes(ctx.from.id)) {
        await ctx.reply('У вас нет прав для выполнения этой команды')
        return
    }

    try {
        const inactiveUsers = await User.findAll({
            where: { 
                is_active: false,
                is_exempt_from_activity_check: false 
            },
            order: [['last_message_date', 'DESC']]
        })

        if (inactiveUsers.length === 0) {
            await ctx.reply('Нет неактивных пользователей')
            return
        }

        let message = `📋 Неактивные пользователи (${inactiveUsers.length}):\n\n`
        
        for (const user of inactiveUsers) {
            const nickname = user.nickname || user.username || 'Без имени'
            const lastMessage = user.last_message_date ? 
                formatDate(user.last_message_date) : 'Никогда'
            const lastBotActivity = user.last_bot_activity_date ? 
                formatDate(user.last_bot_activity_date) : 'Никогда'
            
            message += `👤 ${nickname} (@${user.username})\n`
            message += `   💬 Последнее сообщение: ${lastMessage}\n`
            message += `   🤖 Последняя активность в боте: ${lastBotActivity}\n`
            message += `   🆔 ID: ${user.telegram_id}\n\n`
        }

        // Split message if too long
        const maxLength = 4000
        if (message.length > maxLength) {
            const messages = []
            let currentMessage = `📋 Неактивные пользователи (${inactiveUsers.length}):\n\n`
            
            for (const user of inactiveUsers) {
                const nickname = user.nickname || user.username || 'Без имени'
                const lastMessage = user.last_message_date ? 
                    formatDate(user.last_message_date) : 'Никогда'
                const lastBotActivity = user.last_bot_activity_date ? 
                    formatDate(user.last_bot_activity_date) : 'Никогда'
                
                const userText = `👤 ${nickname} (@${user.username})\n` +
                    `   💬 Последнее сообщение: ${lastMessage}\n` +
                    `   🤖 Последняя активность в боте: ${lastBotActivity}\n` +
                    `   🆔 ID: ${user.telegram_id}\n\n`
                
                if (currentMessage.length + userText.length > maxLength) {
                    messages.push(currentMessage)
                    currentMessage = userText
                } else {
                    currentMessage += userText
                }
            }
            
            if (currentMessage) {
                messages.push(currentMessage)
            }
            
            for (const msg of messages) {
                await ctx.reply(msg)
            }
        } else {
            await ctx.reply(message)
        }
        
    } catch (error) {
        console.error('Error fetching inactive users:', error)
        await ctx.reply('Ошибка при получении списка неактивных пользователей')
    }
})

// Admin command to exempt users from activity checks
bot.command('exempt', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }

    // Check if user is admin
    if (!config.admin_ids?.includes(ctx.from.id)) {
        await ctx.reply('У вас нет прав для выполнения этой команды')
        return
    }

    const args = ctx.message.text.split(' ')
    if (args.length < 2) {
        await ctx.reply('Использование: /exempt <username_или_telegram_id> [username2] [username3] ...')
        return
    }

    const identifiers = args.slice(1) // Get all identifiers except the command
    const results = []
    
    try {
        for (const identifier of identifiers) {
            let user
            
            // Try to find by username first (remove @ if present)
            const username = identifier.startsWith('@') ? identifier.substring(1) : identifier
            user = await User.findOne({ where: { username } })
            
            // If not found by username, try by telegram_id
            if (!user) {
                user = await User.findOne({ where: { telegram_id: identifier } })
            }
            
            if (!user) {
                results.push(`❌ Пользователь ${identifier} не найден`)
                continue
            }
            
            // Check if already exempt
            if (user.is_exempt_from_activity_check) {
                results.push(`⚠️ Пользователь ${user.nickname || user.username} уже исключен из проверки`)
                continue
            }
            
            await user.update({ is_exempt_from_activity_check: true })
            
            const displayName = user.nickname || user.username || 'Без имени'
            results.push(`✅ ${displayName} (@${user.username}) исключен из проверки активности`)
        }
        
        let message = `📝 Результаты обработки ${identifiers.length} пользователей:\n\n`
        message += results.join('\n')
        
        await ctx.reply(message)
        
    } catch (error) {
        console.error('Error exempting users:', error)
        await ctx.reply('Ошибка при исключении пользователей из проверки активности')
    }
})

// Admin command to remove exemption from activity checks
bot.command('unexempt', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }

    // Check if user is admin
    if (!config.admin_ids?.includes(ctx.from.id)) {
        await ctx.reply('У вас нет прав для выполнения этой команды')
        return
    }

    const args = ctx.message.text.split(' ')
    if (args.length < 2) {
        await ctx.reply('Использование: /unexempt <username_или_telegram_id> [username2] [username3] ...')
        return
    }

    const identifiers = args.slice(1) // Get all identifiers except the command
    const results = []
    
    try {
        for (const identifier of identifiers) {
            let user
            
            // Try to find by username first (remove @ if present)
            const username = identifier.startsWith('@') ? identifier.substring(1) : identifier
            user = await User.findOne({ where: { username } })
            
            // If not found by username, try by telegram_id
            if (!user) {
                user = await User.findOne({ where: { telegram_id: identifier } })
            }
            
            if (!user) {
                results.push(`❌ Пользователь ${identifier} не найден`)
                continue
            }
            
            // Check if already not exempt
            if (!user.is_exempt_from_activity_check) {
                results.push(`⚠️ Пользователь ${user.nickname || user.username} уже включен в проверку`)
                continue
            }
            
            await user.update({ is_exempt_from_activity_check: false })
            
            const displayName = user.nickname || user.username || 'Без имени'
            results.push(`✅ ${displayName} (@${user.username}) включен в проверку активности`)
        }
        
        let message = `📝 Результаты обработки ${identifiers.length} пользователей:\n\n`
        message += results.join('\n')
        
        await ctx.reply(message)
        
    } catch (error) {
        console.error('Error removing user exemption:', error)
        await ctx.reply('Ошибка при включении пользователей в проверку активности')
    }
})

// Admin command to view exempt users
bot.command('exempt_list', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }

    // Check if user is admin
    if (!config.admin_ids?.includes(ctx.from.id)) {
        await ctx.reply('У вас нет прав для выполнения этой команды')
        return
    }

    try {
        const exemptUsers = await User.findAll({
            where: { is_exempt_from_activity_check: true },
            order: [['username', 'ASC']]
        })

        if (exemptUsers.length === 0) {
            await ctx.reply('Нет пользователей, исключенных из проверки активности')
            return
        }

        let message = `🔒 Пользователи, исключенные из проверки активности (${exemptUsers.length}):\n\n`
        
        for (const user of exemptUsers) {
            const displayName = user.nickname || user.username || 'Без имени'
            message += `👤 ${displayName} (@${user.username})\n`
            message += `   🆔 ID: ${user.telegram_id}\n\n`
        }

        await ctx.reply(message)
        
    } catch (error) {
        console.error('Error fetching exempt users:', error)
        await ctx.reply('Ошибка при получении списка исключенных пользователей')
    }
})

// - List all runs created by me
bot.action('imauthor', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const events = await Event.findAll({
        include: { model: User, as: 'author' },
        where: { author_id: ctx.user.id, date: { [Op.gte]: today } },
        order: [['date', 'ASC']],
    })
    await ctx.deleteMessage()
    if (events.length === 0) {
        await ctx.reply(config.messages.no_events)
    } else {
        for (let event of events) {
            const buttons = [
                [
                    Markup.button.callback(
                        BUTTON_LABELS.edit,
                        `edit-${event.id}`
                    ),
                ],
                [
                    Markup.button.callback(
                        BUTTON_LABELS.delete,
                        `delete-${event.id}`
                    ),
                ],
                [
                    Markup.button.callback(
                        BUTTON_LABELS.publish,
                        `publish-${event.id}`
                    ),
                ],
            ]
            const keyboard = Markup.inlineKeyboard(buttons).oneTime().resize()
            const message = await eventInfo(event)
            await ctx.replyWithHTML(message, keyboard)
        }
    }
})

// - List all runs I have joined to
bot.action('imparticipant', async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return
    }
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const userId = ctx.from.id
    const user = await User.findOne({
        include: [
            {
                model: Event,
                as: 'events_as_participant',
                required: false,
                where: { date: { [Op.gte]: today } },
                order: [['date', 'ASC']],
            },
        ],
        where: { telegram_id: userId },
    })
    const events = user.events_as_participant
    await ctx.deleteMessage()
    if (events.length === 0) {
        await ctx.reply(config.messages.no_events)
    } else {
        for (const e of events) {
            const event = await Event.findByPk(e.id, {
                include: { model: User, as: 'author' },
            })
            const buttons = [
                Markup.button.callback(
                    BUTTON_LABELS.unjoin,
                    `unjoin-${event.id}`
                ),
            ]
            const keyboard = Markup.inlineKeyboard(buttons)
            const message = await eventInfo(event)
            await ctx.replyWithHTML(message, keyboard)
        }
    }
})

for (const et of config.event_types) {
    bot.action(et, async (ctx) => {
        ctx.session.new_event['type'] = et
        ctx.session.state = 'choose_location'
        await ctx.replyWithHTML(config.messages.choose_location)
    })
}

// Helper function to find and display events
async function findAndDisplayEvents(
    ctx,
    startDate,
    endDate,
    buttonLabel,
    noEventsMessage
) {
    if (ctx.chat.type !== 'private') {
        return
    }
    const events = await Event.findAll({
        where: {
            date: {
                [Op.gte]: startDate,
                ...(endDate && { [Op.lt]: endDate }),
            },
        },
        include: { model: User, as: 'author' },
        order: [
            ['date', 'ASC'],
            ['time', 'ASC'],
        ],
    })

    if (events.length === 0) {
        await ctx.reply(noEventsMessage)
    } else {
        await ctx.reply(`${buttonLabel}:`)
        for (const event of events) {
            const message = await eventInfo(event)
            const userId = ctx.from.id
            const user = await User.findOne({ where: { telegram_id: userId } })
            const is_participant = await event.hasParticipant(user)

            const buttons = [
                [
                    Markup.button.callback(
                        is_participant
                            ? BUTTON_LABELS.unjoin
                            : BUTTON_LABELS.join,
                        is_participant
                            ? `unjoin-${event.id}`
                            : `join-${event.id}`
                    ),
                ],
            ]

            // Add publish button for admins
            if (config.admin_ids?.includes(ctx.from.id)) {
                buttons.push([
                    Markup.button.callback(
                        BUTTON_LABELS.publish,
                        `publish-${event.id}`
                    ),
                ])
            }

            const keyboard = Markup.inlineKeyboard(buttons)
            await ctx.replyWithHTML(message, keyboard)
        }
    }
}

bot.action('find_today', async (ctx) => {
    await ctx.answerCbQuery()
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const tomorrow = new Date(today)
    tomorrow.setDate(tomorrow.getDate() + 1)
    await findAndDisplayEvents(
        ctx,
        today,
        tomorrow,
        BUTTON_LABELS.find_today,
        config.messages.no_events_today
    )
})

bot.action('find_tomorrow', async (ctx) => {
    await ctx.answerCbQuery()
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(0, 0, 0, 0)
    const dayAfterTomorrow = new Date(tomorrow)
    dayAfterTomorrow.setDate(dayAfterTomorrow.getDate() + 1)
    await findAndDisplayEvents(
        ctx,
        tomorrow,
        dayAfterTomorrow,
        BUTTON_LABELS.find_tomorrow,
        config.messages.no_events_tomorrow
    )
})

bot.action('find_week', async (ctx) => {
    await ctx.answerCbQuery()
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const nextWeek = new Date(today)
    nextWeek.setDate(nextWeek.getDate() + 7)
    await findAndDisplayEvents(
        ctx,
        today,
        nextWeek,
        BUTTON_LABELS.find_week,
        config.messages.no_events_this_week
    )
})

bot.action('find_all', async (ctx) => {
    await ctx.answerCbQuery()

    const today = new Date()
    today.setHours(0, 0, 0, 0)

    const events = await Event.findAll({
        where: {
            date: {
                [Op.gte]: today,
            },
        },
        order: [
            ['date', 'ASC'],
            ['time', 'ASC'],
        ],
    })

    const eventDates = events.map((event) => {
        return dayjs(event.date).format('YYYY-MM-DD')
    })

    // Lock all dates except those with events
    findEventCalendar.lock_date_array = []
    let currentDate = dayjs(today)
    const endDate = dayjs(today).add(1, 'day').add(6, 'months')

    while (currentDate.isBefore(endDate)) {
        const dateStr = currentDate.format('YYYY-MM-DD')
        if (!eventDates.includes(dateStr)) {
            findEventCalendar.lock_date_array.push(dateStr)
        }
        currentDate = currentDate.add(1, 'day')
    }

    ctx.session.state = 'find_events_on_date'
    ctx.session.calendar_type = 'find'

    findEventCalendar.startNavCalendar(ctx.msg)
})

// Catch all callback handler
bot.on('callback_query', async (ctx) => {
    const callbackData = ctx.callbackQuery.data
    const eventId = callbackData.split('-')[1]
    const event = await Event.findByPk(eventId, {
        include: { model: User, as: 'author' },
    })

    const handlers = {
        async delete() {
            notifyParticipants(
                event,
                config.messages.event_deleted_notification
            )
            await Event.destroy({ where: { id: eventId } })
            await ctx.deleteMessage()
            await ctx.answerCbQuery(config.messages.event_deleted)
        },
        async publish() {
            const messengerId = config.public_channel_id
            const message = await eventInfo(event)
            const keyboard = Markup.inlineKeyboard([
                [
                    Markup.button.callback(
                        BUTTON_LABELS.join,
                        `join-${event.id}`
                    ),
                ],
                [
                    Markup.button.callback(
                        BUTTON_LABELS.unjoin,
                        `unjoin-${event.id}`
                    ),
                ],
            ])
            await bot.telegram.sendMessage(messengerId, message, {
                parse_mode: 'HTML',
                reply_markup: keyboard.reply_markup,
            })
            await ctx.answerCbQuery(config.messages.event_published)
        },
        async toggleJoin(action) {
            const userId = `${ctx.from.id}`
            const [user, created] = await User.findOrCreate({
                where: { telegram_id: userId },
                defaults: {
                    telegram_id: userId,
                    username: ctx.from.first_name,
                    nickname: ctx.from.username,
                },
            })

            // Update the username in the database only if user already existed
            if (
                !created &&
                (user.username !== ctx.from.first_name ||
                    user.nickname !== ctx.from.username)
            ) {
                user.username = ctx.from.first_name
                user.nickname = ctx.from.username
                await user.save()
            }

            const is_joined = await event.hasParticipant(user)
            ctx.user = user
            let is_changed = false
            if (action === 'join') {
                // Add participant only if they are not already in the event
                if (!is_joined) {
                    await event.addParticipant(user)
                    notifyTheAuthor(
                        event,
                        user,
                        config.messages.joined_notification
                    )
                    is_changed = true
                    
                    // Update bot activity for joining event
                    await updateUserLastBotActivity(ctx.from.id, new Date())
                }
            } else {
                // Remove participant only if they are in the event
                if (is_joined) {
                    await event.removeParticipant(user)
                    is_changed = true
                    
                    // Update bot activity for leaving event
                    await updateUserLastBotActivity(ctx.from.id, new Date())
                }
            }

            if (is_changed) {
                const message = await eventInfo(event)
                let buttons

                if (ctx.chat.type === 'private') {
                    // In private chat, show only one relevant button
                    buttons = [
                        [
                            Markup.button.callback(
                                action === 'join'
                                    ? BUTTON_LABELS.unjoin
                                    : BUTTON_LABELS.join,
                                action === 'join'
                                    ? `unjoin-${event.id}`
                                    : `join-${event.id}`
                            ),
                        ],
                    ]

                    // Add publish button for admins
                    if (config.admin_ids?.includes(ctx.from.id)) {
                        buttons.push([
                            Markup.button.callback(
                                BUTTON_LABELS.publish,
                                `publish-${event.id}`
                            ),
                        ])
                    }
                } else {
                    // In public chats, show both buttons
                    buttons = [
                        [
                            Markup.button.callback(
                                BUTTON_LABELS.join,
                                `join-${event.id}`
                            ),
                        ],
                        [
                            Markup.button.callback(
                                BUTTON_LABELS.unjoin,
                                `unjoin-${event.id}`
                            ),
                        ],
                    ]
                }

                const keyboard = Markup.inlineKeyboard(buttons)

                await ctx.editMessageText(message, {
                    parse_mode: 'HTML',
                    chat_id: ctx.callbackQuery.message.chat.id,
                    message_id: ctx.callbackQuery.message.message_id,
                    reply_markup: keyboard.reply_markup,
                })
            }

            await ctx.answerCbQuery(
                action === 'join'
                    ? config.messages.event_joined
                    : config.messages.event_unjoined
            )
        },
        async editField(field, state) {
            const message = mustache.render(config.messages[field], { event })
            ctx.session.edit_event_id = eventId
            ctx.session.state = state
            await ctx.replyWithHTML(message)
        },
        async edit_time() {
            await handlers.editField('edit_time', 'save_new_time')
        },
        async edit_place() {
            await handlers.editField('edit_location', 'save_new_location')
        },
        async edit_info() {
            await handlers.editField('edit_info', 'save_new_info')
        },
        async edit() {
            const buttons = [
                [
                    Markup.button.callback(
                        BUTTON_LABELS.edit_time,
                        `edit_time-${eventId}`
                    ),
                ],
                [
                    Markup.button.callback(
                        BUTTON_LABELS.edit_place,
                        `edit_place-${eventId}`
                    ),
                ],
                [
                    Markup.button.callback(
                        BUTTON_LABELS.edit_info,
                        `edit_info-${eventId}`
                    ),
                ],
            ]
            await ctx.reply(
                config.messages.edit_message,
                Markup.inlineKeyboard(buttons)
            )
        },
        async info() {
            const message = await eventInfo(event)
            await ctx.answerCbQuery()
            await ctx.replyWithHTML(message)
        },
        async default() {
            const calendarMessageId =
                ctx.session.calendar_type === 'create'
                    ? createEventCalendar.chats.get(
                          ctx.callbackQuery.message.chat.id
                      )
                    : findEventCalendar.chats.get(
                          ctx.callbackQuery.message.chat.id
                      )

            if (ctx.callbackQuery.message.message_id == calendarMessageId) {
                const calendar =
                    ctx.session.calendar_type === 'create'
                        ? createEventCalendar
                        : findEventCalendar
                const res = calendar.clickButtonCalendar(ctx.callbackQuery)
                if (res !== -1) {
                    if (ctx.session.state === 'find_events_on_date') {
                        await findAndDisplayEvents(
                            ctx,
                            dayjs(res).toDate(),
                            dayjs(res).add(1, 'day').toDate(),
                            BUTTON_LABELS.find_date,
                            config.messages.no_upcoming_events
                        )
                    } else {
                        ctx.session.new_event['date'] = res
                        ctx.session.state = 'choose_time'
                        await ctx.replyWithHTML(config.messages.choose_time)
                    }
                }
            } else {
                await ctx.reply(config.messages.unknown_command)
            }
        },
    }

    const action = callbackData.split('-')[0]
    if (action === 'join' || action === 'unjoin') {
        await handlers.toggleJoin(action)
    } else {
        ;(handlers[action] || handlers.default)()
    }
})

// Handler on any text from user
bot.on(message('text'), async (ctx) => {
    if (ctx.chat.type !== 'private') {
        return // Игнорировать сообщения не из приватного чата
    }

    // Validation functions
    const validate_date = (date) => {
        const date_regex = /^\d{4}-\d{2}-\d{2}$/
        return date_regex.test(date)
    }

    const validate_time = (time) => {
        const time_regex = /^\d{2}:\d{2}(\s?-\s?\d{2}:\d{2})?$/
        return time_regex.test(time)
    }

    const save_event = async (ctx) => {
        // Save the event to the database
        const event = new Event(ctx.session.new_event)
        await event.save()
        ctx.session.new_event['id'] = event.id
        
        // Update bot activity for event creation
        await updateUserLastBotActivity(ctx.from.id, new Date())
    }

    // Dispatch object (all logic here)
    const buttons = []
    for (const et of config.event_types) {
        buttons.push([Markup.button.callback(et, et)])
    }
    const dispatch = {
        choose_date: {
            next: 'choose_time',
            message: config.messages.choose_time,
            attr: 'date',
            validation: validate_date,
        },
        choose_time: {
            next: 'choose_type',
            message: config.messages.choose_type,
            keyboard: Markup.inlineKeyboard(buttons),
            attr: 'time',
            validation: validate_time,
        },
        choose_type: {
            next: 'choose_location',
            attr: 'type',
            message: config.messages.choose_location,
        },
        choose_location: {
            next: 'choose_distance',
            attr: 'location',
            message: config.messages.choose_distance,
        },
        choose_distance: {
            next: 'choose_pace',
            attr: 'distance',
            message: config.messages.choose_pace,
        },
        choose_pace: {
            next: 'enter_additional_info',
            attr: 'pace',
            message: config.messages.enter_additional_info,
        },
        enter_additional_info: {
            next: '',
            attr: 'additional_info',
            message: config.messages.event_created,
            action: async (ctx) => {
                await save_event(ctx)
                // Создаем и отправляем клавиатуру после сохранения события
                const keyboard = Markup.inlineKeyboard([
                    [
                        Markup.button.callback(
                            BUTTON_LABELS.publish,
                            `publish-${ctx.session.new_event.id}`
                        ),
                    ],
                ])
                await ctx.reply(config.messages.event_created, keyboard)
                // Возвращаем false чтобы предотвратить стандартную отправку сообщения
                return false
            },
        },
        save_new_time: {
            next: '',
            attr: '',
            message: config.messages.time_saved,
            validation: validate_time,
            action: async (ctx) => {
                const event = await Event.findByPk(ctx.session.edit_event_id)
                notifyParticipants(
                    event,
                    config.messages.time_changed_notification,
                    { new_time: ctx.message.text }
                )
                event.time = ctx.message.text
                await event.save()
            },
        },
        save_new_location: {
            next: '',
            attr: '',
            message: config.messages.location_saved,
            action: async (ctx) => {
                const event = await Event.findByPk(ctx.session.edit_event_id)
                notifyParticipants(
                    event,
                    config.messages.location_changed_notification,
                    { new_location: ctx.message.text }
                )
                event.location = ctx.message.text
                await event.save()
            },
        },
        save_new_info: {
            next: '',
            attr: '',
            message: config.messages.info_saved,
            action: async (ctx) => {
                const event = await Event.findByPk(ctx.session.edit_event_id)
                notifyParticipants(
                    event,
                    config.messages.info_changed_notification,
                    { new_info: ctx.message.text }
                )
                event.additional_info = ctx.message.text
                await event.save()
            },
        },
    }

    const state = ctx.session.state

    if (state in dispatch) {
        const mode = dispatch[state]
        if (mode.validation && !mode.validation(ctx.message.text)) {
            await ctx.reply(config.messages.invalid_input)
            return
        }

        ctx.session.new_event[mode.attr] = ctx.message.text
        ctx.session.state = mode.next
        let message = mode.message
        if (
            state === 'choose_location' &&
            config.static_events.includes(ctx.session.new_event['type'])
        ) {
            ctx.session.state = 'enter_additional_info'
            message = config.messages.enter_additional_info
        }

        if (mode.action) {
            const shouldSendMessage = await mode.action(ctx)
            if (shouldSendMessage === false) return
        }

        await ctx.replyWithHTML(message, mode.keyboard)
    } else {
        await ctx.reply(config.messages.unknown_command)
    }
})

// telegram-inline-calendar отправляет сообщения без обработки ошибок:
// без этого обработчика любой обрыв связи с Telegram завершал процесс
process.on('unhandledRejection', (err) => {
    console.error('❌ Unhandled rejection', err)
})

// Enable graceful stop
// В режиме webhook bot.launch() не вызывается, и bot.stop() бросил бы
// "Bot is not running!": процесс падал при каждой остановке
const shutdown = (signal) => {
    if (process.env.NODE_ENV === 'production') process.exit(0)
    bot.stop(signal)
}
process.once('SIGINT', () => shutdown('SIGINT'))
process.once('SIGTERM', () => shutdown('SIGTERM'))

// TODO:
// - notifications about event (1 hour before)

const eventInfo = async (event) => {
    const participants = []
    for (const x of await event.getParticipants()) {
        if (x.nickname) {
            participants.push(`@${x.nickname}`)
        } else {
            participants.push(x.username)
        }
    }
    const message = mustache.render(config.messages.event_info, {
        title: formatDate(event.date),
        event: event,
        participants: participants.join(', '),
    })
    return message
}

const notifyParticipants = async (event, msg, params) => {
    const participants = await event.getParticipants()
    const vars = params || {}
    const date = new Date(event.date)
    const day = String(date.getDate()).padStart(2, '0')
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const year = date.getFullYear()
    event['formatted_date'] = `${day}.${month}.${year}`
    vars['event'] = event
    const notification = mustache.render(msg, vars)
    const buttons = [
        Markup.button.callback(BUTTON_LABELS.info, `info-${event.id}`),
    ]
    for (const p of participants) {
        try {
            await bot.telegram.sendMessage(p.telegram_id, notification, {
                parse_mode: 'HTML',
                reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
            })
        } catch (error) {
            console.log(
                `Failed to notify user ${p.telegram_id}: ${error.message}`
            )
            // Продолжаем выполнение для остальных пользователей
        }
    }
}

const notifyTheAuthor = async (event, user, msg) => {
    const author = await User.findByPk(event.author_id)
    const notification = mustache.render(msg, { event: event, user: user })
    await bot.telegram.sendMessage(author.telegram_id, notification, {
        parse_mode: 'HTML',
    })
}

// Core function for publishing events
async function publishEventsToChannel(respond) {
    try {
        const today = new Date()
        today.setHours(0, 0, 0, 0)
        const tomorrow = new Date(today)
        tomorrow.setDate(tomorrow.getDate() + 1)

        const events = await Event.findAll({
            where: {
                date: {
                    [Op.gte]: today,
                    [Op.lt]: tomorrow,
                },
            },
            include: { model: User, as: 'author' },
            order: [
                ['date', 'ASC'],
                ['time', 'ASC'],
            ],
        })

        // Send header message to channel
        await bot.telegram.sendMessage(
            config.public_channel_id,
            config.messages.events_for_today,
            { parse_mode: 'HTML' }
        )

        if (events.length === 0) {
            const message = config.messages.no_events_today2
            const keyboard = Markup.inlineKeyboard([
                [
                    Markup.button.url(
                        BUTTON_LABELS.create,
                        `https://t.me/${config.BOT_USERNAME}`
                    ),
                ],
            ])
            await bot.telegram.sendMessage(config.public_channel_id, message, {
                parse_mode: 'HTML',
                reply_markup: keyboard.reply_markup,
            })
            return await respond({
                success: true,
                count: 0,
                message: config.messages.publish_no_events,
            })
        }

        // Publish events
        for (let i = 0; i < events.length; i++) {
            const event = events[i]
            const message = await eventInfo(event)
            let keyboard = null

            if (i === events.length - 1) {
                keyboard = Markup.inlineKeyboard([
                    [
                        Markup.button.url(
                            BUTTON_LABELS.more,
                            `https://t.me/${config.BOT_USERNAME}`
                        ),
                    ],
                ])
            }

            await bot.telegram.sendMessage(config.public_channel_id, message, {
                parse_mode: 'HTML',
                reply_markup: keyboard ? keyboard.reply_markup : undefined,
            })
        }

        return await respond({
            success: true,
            count: events.length,
            message: mustache.render(config.messages.publish_success, {
                count: events.length,
            }),
        })
    } catch (error) {
        console.error('Error publishing events:', error)
        return await respond({
            success: false,
            error: config.messages.publish_error,
        })
    }
}

// Web endpoint handler
const publishTodayEvents = async (req, res) => {
    // STORAGE задан только на Railway: там без токена публикация закрыта
    const authorized = isPublishAuthorized(
        req.get('authorization'),
        process.env.PUBLISH_TOKEN,
        { required: Boolean(process.env.STORAGE) }
    )
    if (!authorized) return res.sendStatus(401)
    await publishEventsToChannel(async (result) => {
        if (!result.success) {
            return res.status(500).send(config.messages.web_publish_error)
        }
        return res.send(
            result.count === 0
                ? config.messages.web_no_events
                : mustache.render(config.messages.web_publish_success, {
                      count: result.count,
                  })
        )
    })
}

if (process.env.NODE_ENV === 'production') {
    // Creating the web server with webhooks
    const PORT = process.env.PORT || config.PORT || 3000
    const app = express()

    async function setupWebhook() {
        // Заранее: неудачный getMe при первом обновлении Telegraf запоминает
        // навсегда, и бот перестаёт отвечать
        bot.botInfo = await bot.telegram.getMe()
        // Set the bot API endpoint
        // allowed_updates задаём явно: без него Telegram сохраняет прежний
        // фильтр, и однажды выставленный извне ["message", ...] молча
        // отрезал нажатия кнопок (callback_query).
        const webhook = await bot.createWebhook({
            domain: config.WEBHOOK_DOMAIN,
            allowed_updates: ['message', 'callback_query', 'my_chat_member'],
        })
        app.use(webhook)
    }
    // Без вебхука бот не получает сообщений: выходим, чтобы Railway перезапустил
    setupWebhook().catch((err) => {
        console.error('❌ Webhook setup failed', err)
        process.exit(1)
    })

    // New endpoint to publish today's events
    app.get('/publish-today-events', publishTodayEvents)

    // The signature
    app.get('/about', (req, res) => {
        res.send(`
        <h1>Sport Event Bot</h1>
        <b>© Ilya Lityuga, 2024</b>`)
    })

    app.listen(PORT, async () => {
        console.log(`* Listening on ${config.WEBHOOK_DOMAIN}:${PORT}`)
    })
} else {
    bot.launch()
}
