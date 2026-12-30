import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const NAME = "session-link";
const REQUIRED = ["PUBLIC_URL", "ALLOWED_REPOS", "WEBHOOK_SECRET", "ADMIN_TOKEN", "COOKIE_KEY", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"];
const OPTIONAL = ["OPERATORS", "SLACK_WEBHOOK_URL"];

function textBindings(source) {
  const missing = REQUIRED.filter((k) => !source[k]);
  if (missing.length) throw new Error(`missing settings: ${missing.join(", ")}`);
  const names = [...REQUIRED, ...OPTIONAL.filter((k) => source[k])];
  return Object.fromEntries(names.map((k) => [k, { type: "text", value: source[k] }]));
}

export async function startRuntime({ dataDir, distDir, settings }) {
  const { compatibilityDate, compatibilityFlags, migrations } = JSON.parse(readFileSync(`${distDir}/build.json`, "utf8"));
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    upstream: settings.PUBLIC_URL,
    resourcePersistencePath: dataDir,
    logRequests: false,
    enableDevRegistry: false,
    unsafeLocalExplorer: false,
    unsafeTriggerHandlers: false,
    telemetry: { enabled: false },
    cf: false,
    workers: [{
      config: {
        name: NAME,
        compatibilityDate,
        compatibilityFlags,
        manifest: {
          mainModule: "index.js",
          modules: { "index.js": { type: "esm", contents: readFileSync(`${distDir}/index.js`, "utf8") } },
        },
        env: {
          ...textBindings(settings),
          LEDGER_DB: { type: "d1", id: NAME },
          OAUTH_KV: { type: "kv", id: NAME },
          EXPORTS: { type: "r2", name: `${NAME}-exports` },
        },
      },
    }],
  });
  const url = await mf.ready;
  const db = await mf.getD1Database("LEDGER_DB", NAME);
  await migrate(db, migrations);
  return { mf, url, db, runScheduled: async () => (await mf.getWorker(NAME)).scheduled({ cron: "17 7 * * *" }) };
}

async function migrate(db, migrations) {
  await db.prepare("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)").run();
  const applied = new Set((await db.prepare("SELECT name FROM d1_migrations").all()).results.map((r) => r.name));
  for (const { name, queries } of migrations) {
    if (applied.has(name)) continue;
    await db.batch([...queries.map((q) => db.prepare(q)), db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name)]);
    console.log(JSON.stringify({ msg: "migration applied", name }));
  }
}

export function msUntilDaily(now, hour = 7, minute = 17) {
  const next = new Date(now);
  next.setUTCHours(hour, minute, 0, 0);
  if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now;
}
