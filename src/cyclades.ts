import { join } from "node:path";
import { parseArgs } from "node:util";
import { Delos } from "./delos";
import { Herald } from "./herald";
import { loadConfig } from "./herald/config";
import { ConversationAgent } from "./herald/conversation";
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
  const bots = config.bots.map((bot) => {
    const agent = new ConversationAgent(delos, config.dataDir, config.env, bot.name);
    return { agent, herald: new Herald(bot.telegram, config.userId, delos, agent, bot) };
  });
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    for (const { agent } of bots) agent.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (values.prune) console.log(`已清理 ${delos.pruneExpired()} 筆到期事件。`);
    else {
      console.log("herald 已啟動，等待 Telegram 訊息。");
      await Promise.all(bots.map(({ herald }) => herald.run(controller.signal)));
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
