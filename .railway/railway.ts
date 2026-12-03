import { defineRailway, github, image, preserve, project, service, volume } from "railway/iac";

const REGION = "europe-west4-drams3a"; // Амстердам

export default defineRailway(() => {
  const data = volume("bot-data", { region: REGION, sizeMB: 1024 });

  const bot = service("bot", {
    source: github("tulaman/sport-event-bot", { branch: "main" }),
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
    },
  });

  // Ежедневный пост о сегодняшних мероприятиях: 03:00 UTC = 06:00 по Москве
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
