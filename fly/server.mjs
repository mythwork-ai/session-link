import { config } from "@dotenvx/dotenvx";
import { createGateway } from "./gateway.mjs";
import { msUntilDaily, startRuntime } from "./runtime.mjs";

config({ path: ".env.prod", overload: true, strict: true, quiet: true });

const { mf, url, runScheduled } = await startRuntime({
  dataDir: process.env.DATA_DIR ?? "/data",
  distDir: new URL("./dist", import.meta.url).pathname,
  settings: process.env,
});
const gateway = createGateway(url);
const port = Number(process.env.PORT ?? 8080);
gateway.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "listening", port })));

let timer;
function scheduleDaily() {
  timer = setTimeout(async () => {
    try {
      const { outcome } = await runScheduled();
      console.log(JSON.stringify({ msg: "daily job finished", outcome }));
    } catch (e) {
      console.error(JSON.stringify({ msg: "daily job failed", error: String(e) }));
    }
    scheduleDaily();
  }, msUntilDaily(Date.now()));
}
scheduleDaily();

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, async () => {
    clearTimeout(timer);
    gateway.close();
    gateway.closeAllConnections();
    await mf.dispose();
    process.exit(0);
  });
}
