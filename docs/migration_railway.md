# Переезд с DigitalOcean на Railway

> Выполнено 2026-12-03. Тестовый режим (`CUTOVER`, `TEST_*`) из `.railway/railway.ts` уже убран,
> документ оставлен как запись о переезде.

Бот работает на Railway с SQLite на volume. Инфраструктура описана в `.railway/railway.ts`.

## Чего не делать до переключения

- **Не мержить ветку в `main`.** DigitalOcean пересоберёт приложение, а в боевой базе
  может не быть колонок, которые ждёт код из `main`. Railway деплоится из `railway-migration`.
- **Не менять переменные приложения в DO и не отзывать токен.** Смена переменных запускает
  деплой текущего `main`, а он падает без `TG_API_ID`, если эта переменная не задана.
  В DO остался бы старый деплой с уже отозванным токеном.

Боевой токен отзывается в момент переключения (раздел 2). **Тянуть с переключением не стоит.**

Уже сейчас проверить в DO, что у кластера БД заданы Trusted Sources (приложение и твой IP).

## 1. Подготовка (боевой бот не затрагивается)

Поставить SDK для `.railway/railway.ts`:

```bash
npm install -D railway
```

Закоммитить вместе с `package.json` и lock-файлом и запушить ветку `railway-migration`,
в `main` не мержить.

```bash
railway init --name sport-event-bot
```

Завести в BotFather тестового бота и добавить его администратором в тестовый канал.
Заполнить `TEST_CHANNEL_ID` и `TEST_BOT_USERNAME` в `.railway/railway.ts`.

```bash
railway config plan
```

Прочитать план целиком, затем:

```bash
railway config apply
```

**Домен и секреты:**

```bash
railway domain --service bot --port 8080
```

Токен тестового бота (CLI принимает значение через `--stdin` только из конвейера):

```bash
read -rs "T?Токен тестового бота: " && printf %s "$T" | railway variable set TG_TOKEN --stdin --service bot --skip-deploys
```

```bash
openssl rand -hex 32 | railway variable set PUBLISH_TOKEN --stdin --service bot --skip-deploys
```

```bash
railway redeploy --service bot --from-source
```

Cron-сервис получает домен и токен только при своём деплое, поэтому передеплоить и его:

```bash
railway redeploy --service publish-today-events --from-source
```

**Репетиция переноса данных.** Добавить свой IP в Trusted Sources базы в DO.

```bash
read -rs "SOURCE_DB_PASSWORD?Пароль БД: " && export SOURCE_DB_PASSWORD
```

```bash
STORAGE=rehearsal.sqlite NODE_ENV=production npm run db:migrate
```

```bash
STORAGE=rehearsal.sqlite NODE_ENV=production npm run db:import
```

Скрипт только читает MySQL. Если он сообщит о строках-сиротах, посмотреть список и
при согласии повторить с `SKIP_ORPHANS=1` на новом файле. Любая другая ошибка здесь
означает, что схема боевой базы не такая, как ожидает скрипт: дальше не идти.

**Проверить загрузку на volume** этим же файлом. Команды `volume files` работают только
при запущенном сервисе `bot`, поэтому сначала убедиться, что деплой прошёл:

```bash
railway service list
```

```bash
railway volume files --volume bot-data upload rehearsal.sqlite /bot.sqlite.incoming --overwrite
```

```bash
railway redeploy --service bot
```

В логах должна появиться строка «База заменена загруженной».

**Проверить тестового бота:** `/start`, `/create`, `/find`, участие в событии, `/my_events`.
В нём теперь настоящие события: чужие не менять и не отменять.

**Проверить cron.** Пост должен появиться в тестовом канале:

```bash
railway cron run --service publish-today-events
```

```bash
railway cron list --service publish-today-events
```

## 2. Переключение (простой около 10 минут)

Не делать около 03:00 UTC: в это время срабатывает cron.

1. В BotFather выполнить `/revoke` для **боевого** бота и получить новый токен.
   С этого момента DO не может ни постить в канал, ни вернуть webhook себе.
2. Сразу снять webhook новым токеном. Сообщения не теряются: Telegram хранит их в очереди.

   ```bash
   read -rs "TG_TOKEN?Новый боевой токен: " && export TG_TOKEN
   ```

   ```bash
   curl -fsS "https://api.telegram.org/bot$TG_TOKEN/deleteWebhook"
   ```

   ```bash
   curl -fsS "https://api.telegram.org/bot$TG_TOKEN/getWebhookInfo"
   ```

   Поле `url` должно быть пустым.

3. Перенести свежие данные в новый файл. **Любая ошибка здесь означает стоп**: файл не загружать.

   ```bash
   rm -f bot.sqlite && STORAGE=bot.sqlite NODE_ENV=production npm run db:migrate && STORAGE=bot.sqlite NODE_ENV=production npm run db:import
   ```

   Должны вывестись числа строк `users`, `events`, `Participant` и «Готово».

4. Загрузить на volume под временным именем. Бот сам подменит базу при следующем старте.

   ```bash
   railway volume files --volume bot-data upload bot.sqlite /bot.sqlite.incoming --overwrite
   ```

   ```bash
   railway volume files --volume bot-data list /
   ```

5. Задать боевой токен:

   ```bash
   printf %s "$TG_TOKEN" | railway variable set TG_TOKEN --stdin --service bot --skip-deploys
   ```

6. В `.railway/railway.ts` поставить `CUTOVER = true`, затем `railway config plan`.
   Ожидается удаление `PUBLIC_CHANNEL_ID` и `BOT_USERNAME`.

   ```bash
   railway config apply
   ```

   ```bash
   railway variable list --service bot
   ```

   `PUBLIC_CHANNEL_ID` и `BOT_USERNAME` в списке быть не должно. Если остались, удалить их
   в настройках сервиса: иначе боевой пост уйдёт в тестовый канал.

   ```bash
   railway redeploy --service bot
   ```

7. Проверить:

   ```bash
   curl -fsS "https://api.telegram.org/bot$TG_TOKEN/getWebhookInfo"
   ```

   В `url` должен быть домен Railway. В логах «База заменена загруженной», в боте
   `/find` и `/my_events` показывают настоящие события.

8. Закоммитить и запушить `CUTOVER = true` в `railway-migration`. Иначе `config apply`
   из старой копии файла вернёт тестовый канал.

**Если в логах «не годится, база не тронута»**, бот не стартует, а команды `volume files`
без запущенного сервиса не работают. Включить режим обслуживания (переменная запускает деплой):

```bash
railway variable set MAINTENANCE=1 --service bot
```

Дождаться в логах «Режим обслуживания», убрать негодный файл и загрузить исправный (шаг 4):

```bash
railway volume files --volume bot-data delete /bot.sqlite.incoming --yes
```

Затем выключить режим и убедиться, что бот стартовал:

```bash
railway variable delete MAINTENANCE --service bot
```

```bash
railway redeploy --service bot
```

**Если что-то пошло не так.** Простого отката в DO нет: там старый токен. Сначала чинить
на Railway: Telegram хранит непринятые сообщения до суток. Для возврата в DO пришлось бы
задать там новый `TG_TOKEN` вместе с `TG_API_ID` и `TG_API_HASH`, и этот путь не проверен.
Поэтому не переключаться без успешной репетиции.

## 3. Уборка

1. На следующее утро убедиться, что пост в канале вышел один раз.
2. Включить расписание бэкапов volume (настройки сервиса, вкладка Backups).
3. Снять дамп MySQL и сохранить вне репозитория.
4. **Удалить** в DO приложение и кластер БД: только после этого прекращаются списания.
5. Только после этого смержить ветку в `main`, поставить `BRANCH = "main"`, выполнить
   `railway config apply` и закоммитить это изменение. Тогда же убрать из `railway.ts`
   `TEST_CHANNEL_ID`, `TEST_BOT_USERNAME` и ветку `!CUTOVER`, поправив
   `test/railway-iac.test.js`.
6. Отдельным коммитом убрать `appspec.yaml`, `.env.production`, `config/ca-certificate.crt`,
   ветку MySQL в `db.js` и `config/database.js`, поля `DB_*` и старый `WEBHOOK_DOMAIN`.
7. Удалить локальные `rehearsal.sqlite` и `bot.sqlite` и файл `/bot.sqlite.previous`
   на volume: в них данные пользователей.

## Что изменится в поведении

- `/exempt` и `/unexempt` в SQLite ищут `username` с учётом регистра (в MySQL без учёта).
- `activity_monitor.js` по cron не запускается ни в DO, ни здесь. Чтобы запускать его на Railway,
  добавить `TG_API_ID`, `TG_API_HASH`, `TG_STRING_SESSION` в `env` сервиса `bot` как `preserve()`,
  задать значения и выполнить `railway ssh --service bot -- node activity_monitor.js`.
