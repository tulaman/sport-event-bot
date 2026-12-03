import { defineRailway, github, image, preserve, project, service, volume } from "railway/iac";

// false - проверка с тестовым ботом и тестовым каналом.
// true  - после переключения: боевой канал из config/production.json.
const CUTOVER = false;

// Нужны только пока CUTOVER = false
const TEST_CHANNEL_ID = "@test_sport_event"; // id тестового канала, куда добавлен тестовый бот
const TEST_BOT_USERNAME = "dev_sport_event_bot"; // username тестового бота без @

// Не main, пока жив DigitalOcean: он пересобирается на каждый push в main.
// После удаления приложения в DO смержить ветку и поменять на "main".
const BRANCH = "railway-migration";

const REGION = "europe-west4-drams3a"; // Амстердам

export default defineRailway(() => {
  // С пустыми значениями бот молча взял бы боевые канал и username
  if (!CUTOVER) {
    for (const [name, value] of Object.entries({ TEST_CHANNEL_ID, TEST_BOT_USERNAME })) {
      if (!value) throw new Error(`Заполни ${name} в .railway/railway.ts`);
    }
  }

  const data = volume("bot-data", { region: REGION, sizeMB: 1024 });

  const bot = service("bot", {
    source: github("tulaman/sport-event-bot", { branch: BRANCH }),
    start: "npm run start:railway",
    healthcheck: "/about",
    // Строго один экземпляр: SQLite лежит на volume
    replicas: { [REGION]: 1 },
    volumeMounts: { "/data": data },
    env: {
      NODE_ENV: "production",
      STORAGE: "/data/bot.sqlite",
      PORT: "8080",
      RAILPACK_NODE_VERSION: "22",
      TG_TOKEN: preserve(),
      PUBLISH_TOKEN: preserve(),
      ...(CUTOVER
        ? {}
        : {
            PUBLIC_CHANNEL_ID: TEST_CHANNEL_ID,
            BOT_USERNAME: TEST_BOT_USERNAME,
          }),
    },
  });

  // Замена воркера docker-cron: 03:00 UTC = 06:00 по Москве.
  // Создаётся сразу, чтобы проверить его на тестовом канале.
  const publish = service("publish-today-events", {
    source: image("curlimages/curl:8.23.0"),
    start:
      '/bin/sh -c \'curl -fsS --max-time 120 -H "Authorization: Bearer $PUBLISH_TOKEN" "https://$BOT_HOST/publish-today-events"\'',
    deploy: { cronSchedule: "0 3 * * *", restartPolicyType: "NEVER" },
    env: {
      BOT_HOST: bot.env.RAILWAY_PUBLIC_DOMAIN,
      PUBLISH_TOKEN: bot.env.PUBLISH_TOKEN,
    },
  });

  return project("sport-event-bot", {
    resources: [data, bot, publish],
  });
});
