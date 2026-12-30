import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../worker/scripts/setup-lib.mjs";

const worker = fileURLToPath(new URL("../worker/", import.meta.url));
const dist = fileURLToPath(new URL("./dist/", import.meta.url));
const { unstable_splitSqlQuery: splitSql } = createRequire(`${worker}package.json`)("wrangler");

execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", dist, "-c", "wrangler.template.jsonc"], {
  cwd: worker, stdio: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
});
const config = parseJsonc(readFileSync(`${worker}wrangler.template.jsonc`, "utf8"));
const migrations = readdirSync(`${worker}migrations`).filter((f) => f.endsWith(".sql")).sort()
  .map((name) => ({ name, queries: splitSql(readFileSync(`${worker}migrations/${name}`, "utf8")) }));
writeFileSync(`${dist}build.json`, JSON.stringify({
  compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags, migrations,
}));
