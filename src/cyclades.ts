import { join } from "node:path";
import { parseArgs } from "node:util";
import { Delos } from "./delos";
import { Herald } from "./herald";
import { loadConfig } from "./herald/config";
import { Navarch } from "./herald/navarch";
import { createNarrator } from "./herald/narrator";
import { LocalMotu } from "./motu/local";

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg, index) => index !== 0 || arg !== "--"),
    options: { config: { type: "string" }, prune: { type: "boolean" } },
  });
  if (!values.config) {
    console.error("用法：bun run cyclades -- --config <path> [--prune]");
    process.exitCode = 1;
    return;
  }
  process.umask(0o077);
  const config = await loadConfig(values.config);
  const motu = new LocalMotu(config.motuRemotes, undefined, config.env);
  const delos = new Delos(join(config.dataDir, "delos.sqlite"), motu, config.work);
  const navarch = new Navarch(delos, config.dataDir, config.env, undefined, undefined, config.persona);
  const narrator = createNarrator(config.dataDir, config.env, config.persona);
  const herald = new Herald(config.telegram, config.userId, delos, navarch, narrator);
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    navarch.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (values.prune) console.log(`已清理 ${delos.pruneExpired()} 筆到期事件。`);
    else {
      console.log("herald 已啟動，等待 Telegram 訊息。");
      await herald.run(controller.signal);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await motu.close();
    delos.close();
  }
}

await main().catch(() => {
  console.error("Cyclades 無法啟動，請檢查設定檔、路徑與資料目錄權限。");
  process.exitCode = 1;
});
