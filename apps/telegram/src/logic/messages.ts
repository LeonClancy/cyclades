import type {
  ChatSession,
  Machine,
  PublishedEvent,
  Result,
  Work,
} from "@cyclades/contract";
import { approvalButton, decisionButton } from "./callback";

export type Markup =
  | { inline_keyboard: { text: string; callback_data: string }[][] }
  | { force_reply: true };

const actions = {
  shell: "執行 shell 指令",
  read: "讀取檔案",
  write: "寫入檔案",
  network: "連線",
  push: "推送 Git branch",
  pullRequest: "開啟 PR",
  merge: "合併",
  webAccess: "啟用上網工具",
} as const;

const failureReasons = {
  limitExceeded: "已達用量上限",
  executionError: "執行出錯",
  interrupted: "工作中斷",
} as const;

export const help = [
  "/pair <配對碼>",
  "/work [--agent claude|codex|gemini] [--model <名稱>] [--effort off|low|medium|high] [--web] <repo> <提示>",
  "/new 開啟新的聊天",
  "/provider <claude|codex|gemini>",
  "/model <名稱|default>",
  "/effort <off|low|medium|high|default>",
  "/session 查看聊天設定",
  "/works",
  "/show <工作 ID>",
  "/send <工作 ID> <訊息>",
  "/stop <工作 ID>",
  "/machines",
  "/help",
].join("\n");

export function sessionSummary(session: ChatSession): string {
  return [
    `聊天 ${session.id.slice(0, 8)}（${session.mode === "archon" ? "Archon" : "群聊"}）`,
    `Agent　${session.agent}`,
    `Model　${session.model ?? "預設"}`,
    `Effort　${session.effort ?? "預設"}`,
  ].join("\n");
}

export function chatError(
  code?: Extract<Result, { ok: false }>["error"]["code"],
): string {
  switch (code) {
    case "conflict":
      return "上一則聊天訊息還在處理，請稍後再試。";
    case "notFound":
      return "目前沒有聊天。請先傳訊息或用 /new 開啟聊天。";
    case "invalid":
      return "目前沒有相容的聊天設定。請確認供應商、模型或 effort。";
    default:
      return "聊天暫時無法完成，請稍後再試。";
  }
}

export function shortId(id: Work["id"]): string {
  return id.slice(0, 8);
}

export function workSummary(work: Work): string {
  return `${shortId(work.id)} ${work.repo} ${work.state} agent=${work.agent} model=${work.model ?? "預設"} effort=${work.effort ?? "預設"}`;
}

export function machineSummary({
  name,
  repos,
  online,
  capabilities,
}: Machine): string {
  return [
    `${name}（${online ? "上線" : "離線"}） ${repos.join("、")}`,
    ...Object.entries(capabilities).map(
      ([agent, details]) => `${agent} ${JSON.stringify(details)}`,
    ),
  ].join("\n");
}

export function awaiting(work: Work): boolean {
  return (
    work.state === "awaitingDecision" ||
    work.state === "awaitingApproval" ||
    work.state === "paused"
  );
}

function clean(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove ANSI escape sequences from agent text
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: keep readable newlines while removing other controls
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
  );
}

export function boundedText(text: string, workId?: Work["id"]): string {
  const safe = clean(text);
  if (safe.length <= 4096) return safe;
  const suffix =
    workId === undefined
      ? "\n…（內容已截斷）"
      : `\n…（已截斷，可用 cyc show ${workId} 查看完整內容。）`;
  return (
    safe.slice(0, 4096 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix
  );
}

type EventMessage = { text: string; markup?: Markup };

export function eventMessage(event: PublishedEvent): EventMessage | undefined {
  const work = `工作 ${shortId(event.workId)}`;
  switch (event.type) {
    case "needsDecision": {
      const options = event.options ?? [];
      const choices = options
        .map((option, index) => `${index + 1}. ${clean(option)}`)
        .join("\n");
      return {
        text: [
          `${work} 需要決策。回覆這則訊息即可作答。`,
          `Agent 提問\n${event.question}`,
          choices,
          event.hint ? `Agent 提示\n${event.hint}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        markup:
          options.length === 0
            ? { force_reply: true }
            : {
                inline_keyboard: options.map((option, index) => [
                  {
                    text: `${index + 1}. ${clean(option)
                      .replace(/\s+/g, " ")
                      .slice(0, 60)
                      .replace(/[\uD800-\uDBFF]$/, "")}`,
                    callback_data: decisionButton(index),
                  },
                ]),
              },
      };
    }
    case "needsApproval": {
      const { kind, command, path, domain, branch } = event.action;
      const target = [command, path, domain, branch].filter(Boolean).join(" ");
      return {
        text: [
          `${work} 需要核准。\n動作　${actions[kind]}${target ? `\n目標　${target}` : ""}`,
          `Agent 理由\n${event.reason}`,
        ].join("\n\n"),
        markup: {
          inline_keyboard: [
            [
              { text: "允許", callback_data: approvalButton("allow") },
              { text: "拒絕", callback_data: approvalButton("deny") },
              { text: "停止", callback_data: approvalButton("stop") },
            ],
          ],
        },
      };
    }
    case "completed":
      return {
        text: [
          `${work} 已完成。`,
          event.output.branch ? `Branch　${event.output.branch}` : "",
          `Agent 摘要\n${event.summary}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      };
    case "failed":
      return { text: `${work} 失敗（${failureReasons[event.reason]}）。` };
    case "stopped":
      return { text: `${work} 已停止。` };
    case "approvalExpired":
      return { text: `${work} 的核准已逾時。` };
    case "started":
    case "toolCall":
    case "usage":
      return undefined;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}
