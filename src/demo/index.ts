import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import type { WorkEvent } from "../contract";
import { ClaudeAdapter } from "../motu/adapters/claude";
import { git, pushWorkBranch, workBranch, workBranchCommit } from "../motu/git";
import { loadIsolationConfig } from "../motu/isolation";

async function localRemote(url: string): Promise<string> {
  if (!isAbsolute(url) || url.includes("\n")) throw new Error("demo 的 origin 必須是單一本機 bare repo 路徑");
  const path = await realpath(url);
  if (await git(path, ["rev-parse", "--is-bare-repository"]) !== "true") throw new Error("demo 的 origin 必須是 bare repo");
  return path;
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg, index) => index !== 0 || arg !== "--"),
    options: {
      config: { type: "string" },
      repo: { type: "string" },
      "push-remote": { type: "string" },
      prompt: { type: "string" },
      "max-turns": { type: "string", default: "15" },
      "max-budget-usd": { type: "string", default: "1" },
    },
  });
  if (!values.config || !values.repo || !values["push-remote"] || !values.prompt?.trim()) {
    throw new Error('用法：bun run demo -- --config <path> --repo <path> --push-remote <bare repo> --prompt "<文字>"');
  }

  const maxTurns = Number(values["max-turns"]);
  const maxBudgetUsd = Number(values["max-budget-usd"]);
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || !Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
    throw new Error("max-turns 須為正整數，max-budget-usd 須大於零");
  }

  const isolation = await loadIsolationConfig(values.config);
  const cwd = await realpath(values.repo);
  const origin = await localRemote(values["push-remote"]);
  if (await realpath(await git(cwd, ["rev-parse", "--show-toplevel"])) !== cwd) throw new Error("請指定 demo repo 根目錄");
  const workId = crypto.randomUUID();
  const branch = workBranch(workId);
  const base = await git(cwd, ["rev-parse", "HEAD"]);
  await git(cwd, ["switch", "-c", branch]);

  const line = createInterface({ input: process.stdin });
  const answers = line[Symbol.asyncIterator]();
  const events: WorkEvent[] = [];
  let wake: (() => void) | undefined;
  let usage: Extract<WorkEvent, { type: "usage" }> | undefined;
  let pending: Promise<void> | undefined;
  const adapter = new ClaudeAdapter((event) => {
    const { at, type, workId: id, ...fields } = event;
    console.log(`${at} ${type} ${JSON.stringify({ workId: id, ...fields })}`);
    if (event.type === "usage") usage = event;
    events.push(event);
    wake?.();
  });
  const stop = () => { void adapter.stop(workId).catch((error) => console.error(String(error))); };
  process.on("SIGINT", stop);

  try {
    console.log(`工作 branch ${branch}`);
    adapter.start({
      workId, agent: "claude", cwd, isolation, maxTurns, maxBudgetUsd,
      prompt: values.prompt,
      machineContext: [
        `機器名稱 ${hostname()}。工作 branch 為 ${branch}。`,
        "這是本機 demo fixture。修改完成後請在這個 branch 用 git add 與 git commit 建立本機 commit。",
        "用 git commit -m '描述'，各個 Git 指令分開呼叫，推送由 motu 負責。",
      ].join(" "),
    });

    for (;;) {
      if (!events.length) await new Promise<void>((resume) => { wake = resume; });
      const event = events.shift()!;
      switch (event.type) {
        case "needsDecision":
        case "needsApproval": {
          if (pending) await pending;
          pending = (async () => {
            if (event.type === "needsDecision") {
              console.log(`問題 ${JSON.stringify(event.question)}`);
              if (event.options?.length) console.log(`選項 ${JSON.stringify(event.options)}`);
              if (event.hint) console.log(`作答提示 ${JSON.stringify(event.hint)}`);
              console.log("回答 >");
            } else {
              console.log(`動作 ${JSON.stringify(event.action)}`);
              if (event.reason) console.log(`Claude 提供的理由 ${JSON.stringify(event.reason)}`);
              console.log("核准 [allow / deny / stop] >");
            }
            for (;;) {
              const reply = await answers.next();
              if (reply.done) return adapter.stop(workId);
              const text = reply.value.trim();
              console.log(`輸入 ${JSON.stringify(text)}`);
              if (event.type === "needsDecision" && text) return adapter.send(workId, text);
              if (event.type === "needsApproval" && (text === "allow" || text === "deny" || text === "stop")) {
                return adapter.answerApproval(workId, event.approvalId, text);
              }
              console.log("請重新輸入 >");
            }
          })().catch((error) => {
            console.error(String(error));
            stop();
          }).finally(() => { pending = undefined; });
          break;
        }
        case "completed": {
          const ref = `refs/heads/${branch}`;
          const commit = await workBranchCommit(cwd, workId);
          console.log(`摘要 ${JSON.stringify(event.summary)}`);
          console.log(`最終用量 ${JSON.stringify(usage ?? {})}`);
          if (commit === base) {
            console.log(`motu push 未推送 ${branch}，工作 branch 沒有新 commit`);
          } else {
            await pushWorkBranch(cwd, workId, origin);
            const pushed = await git(origin, ["rev-parse", "--verify", ref]);
            if (pushed !== commit) throw new Error("bare repo 的 branch 未指向工作 commit");
            console.log(`motu push 已推送 ${branch} ${pushed}`);
          }
          return;
        }
        case "failed":
        case "stopped":
          console.log(`摘要 ${event.type === "failed" ? JSON.stringify(event.detail) : "工作已停止"}`);
          console.log(`最終用量 ${JSON.stringify(usage ?? {})}`);
          console.log(`motu push 未推送 ${branch}`);
          process.exitCode = 1;
          return;
      }
    }
  } finally {
    line.close();
    process.off("SIGINT", stop);
  }
}

await main().catch((error) => {
  console.error(String(error));
  process.exitCode = 1;
});
