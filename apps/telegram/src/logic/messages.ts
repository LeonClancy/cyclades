import {
  type Agent,
  AgentSchema,
  type ChatSession,
  type DeployUpdate,
  type Machine,
  type MergeUpdate,
  type PublishedEvent,
  type Result,
  type Work,
} from "@cyclades/contract";
import {
  approvalButton,
  decisionButton,
  deployCancelButton,
  deployConfirmButton,
  mergeButton,
  settingButton,
} from "./callback";
import type { ChatMenuKind } from "./commands";
import {
  escapeHtml,
  formatTelegramMessages,
  markdownToTelegramHtml,
  renderedTelegramLength,
} from "./format";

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
  "/work [--agent claude|codex|gemini] [--model <名稱>] [--effort off|low|medium|high|xhigh|max|ultra] [--web] <repo> <提示>",
  "/new 開啟新的聊天",
  "/provider [claude|codex|gemini]",
  "/model [名稱|default]",
  "/effort [off|low|medium|high|xhigh|max|ultra|default]",
  "/fast [on|off|default]",
  "/provider、/model、/effort、/fast 不帶參數可開啟按鈕選單。",
  "/session 查看聊天設定",
  "/deploy [repo] · /deploy reset [部署 ID]",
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
    `Fast　${session.fast ? "開啟" : "關閉"}`,
  ].join("\n");
}

export function chatMenu(
  kind: ChatMenuKind,
  settings: Pick<
    ChatSession,
    "agent" | "model" | "effort" | "fast" | "machineId"
  >,
  machines: Machine[],
  pinned: string | null,
  defaultAgent: Agent,
): EventMessage {
  const { agent, model, effort, fast, machineId } = settings;
  const online = machines.filter(
    (machine) => machine.online && (pinned === null || machine.name === pinned),
  );
  const inline_keyboard: { text: string; callback_data: string }[][] = [];
  const hints: string[] = [];
  function option(value: string, label: string, selected: boolean) {
    const callback_data = settingButton(kind, value);
    if (callback_data === undefined) {
      hints.push(
        `${selected ? "（使用中）" : ""}${label}：請用 /model ${value}`,
      );
      return;
    }
    inline_keyboard.push([
      {
        text: `${selected ? "✓ " : ""}${clean(label)}`
          .slice(0, 128)
          .toWellFormed(),
        callback_data,
      },
    ]);
  }
  const supported = online.filter(
    (machine) => machine.capabilities[agent] !== undefined,
  );
  const machine =
    supported.find(({ id }) => id === machineId) ??
    supported.find(({ capabilities }) => {
      const capability = capabilities[agent];
      if (model === null) return true;
      return capability?.modelCatalog?.length
        ? capability.modelCatalog.some(({ id }) => id === model)
        : capability?.models?.includes(model) !== false;
    });
  const capability = machine?.capabilities[agent];
  const catalog = capability?.modelCatalog;
  const current = catalog?.find((entry) =>
    model === null ? entry.isDefault === true : entry.id === model,
  );
  let title: string;
  if (kind === "provider") {
    title = "選擇供應商";
    for (const provider of AgentSchema.options)
      if (
        online.some(({ capabilities }) => capabilities[provider] !== undefined)
      )
        option(
          provider,
          provider === defaultAgent ? `${provider}（預設）` : provider,
          provider === agent,
        );
  } else if (kind === "model") {
    title = "選擇模型";
    option("default", "預設", model === null);
    const entries = catalog?.length
      ? catalog
      : (capability?.models ?? []).map((id) => ({
          id,
          name: id,
          isDefault: false,
        }));
    for (const entry of entries) {
      if (entry.id === "default") continue;
      const name =
        entry.name === entry.id ? entry.id : `${entry.name} (${entry.id})`;
      option(
        entry.id,
        `${name}${entry.isDefault ? "（預設）" : ""}`,
        entry.id === model,
      );
    }
    if (entries.length === 0)
      hints.push("目前沒有可顯示的模型目錄，可用 /model <名稱> 指定。");
  } else if (kind === "effort") {
    title = "選擇 effort";
    option("default", "預設", effort === null);
    const levels =
      current?.efforts ??
      (capability?.effort === true ? ["off", "low", "medium", "high"] : []);
    for (const level of levels) option(level, level, level === effort);
  } else {
    title = "快速模式";
    const available =
      current === undefined
        ? capability?.fast === true
        : current.supportsFast === true;
    if (available) option("1", "開啟", fast);
    else hints.push("目前的模型不支援快速模式。");
    if (available || fast) option("0", "關閉（預設）", !fast);
  }
  if (inline_keyboard.length === 0 && hints.length === 0)
    hints.push("目前沒有上線的供應商。");
  return {
    text: boundedText([title, ...hints].join("\n")),
    ...(inline_keyboard.length === 0 ? {} : { markup: { inline_keyboard } }),
  };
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
      return "目前沒有相容的聊天設定。請確認供應商、模型、effort 或快速模式。";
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

/** `text` is the plain fallback; `html`, when present, is bounded Telegram HTML. */
export type EventMessage = { text: string; html?: string; markup?: Markup };

export type Section = {
  plain: string;
  html: string;
  label?: string;
  markdown?: string;
};

const telegramLimit = 4096;

function fixed(text: string): Section {
  const safe = clean(text);
  return { plain: safe, html: escapeHtml(safe) };
}

function agentMarkdown(label: string | undefined, markdown: string): Section {
  const safe = clean(markdown);
  const head = label === undefined ? "" : `<b>${escapeHtml(label)}</b>\n`;
  return {
    plain: label === undefined ? safe : `${label}\n${safe}`,
    html: `${head}${markdownToTelegramHtml(safe)}`,
    ...(label === undefined ? {} : { label }),
    markdown: safe,
  };
}

/** Joins sections into plain text and Telegram HTML, shrinking the largest agent section to fit. */
export function richText(
  sections: Section[],
  workId?: Work["id"],
): { text: string; html?: string } {
  const text = sections.map(({ plain }) => plain).join("\n\n");
  const join = (parts: Section[]) => parts.map(({ html }) => html).join("\n\n");
  const html = join(sections);
  if (renderedTelegramLength(html) <= telegramLimit) return { text, html };
  let index = -1;
  for (const [i, section] of sections.entries())
    if (
      section.markdown !== undefined &&
      (index < 0 ||
        section.markdown.length > (sections[index]?.markdown?.length ?? 0))
    )
      index = i;
  const target = sections[index];
  if (target?.markdown === undefined) return { text };
  const head =
    target.label === undefined ? "" : `<b>${escapeHtml(target.label)}</b>\n`;
  const suffix = escapeHtml(
    workId === undefined
      ? "…（內容已截斷）"
      : `…（已截斷，可用 cyc show ${workId} 查看完整內容。）`,
  );
  const rest = sections.map((section, i) =>
    i === index ? { ...section, html: `${head}\n${suffix}` } : section,
  );
  const budget = telegramLimit - renderedTelegramLength(join(rest));
  if (budget < 1) return { text };
  const first = formatTelegramMessages(target.markdown, budget)[0]?.html ?? "";
  const bounded = join(
    sections.map((section, i) =>
      i === index
        ? { ...section, html: `${head}${first}\n${suffix}` }
        : section,
    ),
  );
  return renderedTelegramLength(bounded) <= telegramLimit
    ? { text, html: bounded }
    : { text };
}

export function deploymentMessage(
  update: DeployUpdate,
): EventMessage | undefined {
  const { repo, state, step, preview } = update;
  const target = preview?.to.slice(0, 8) ?? "";
  const failureStep = step === null ? "" : `（步驟：${step}）`;
  switch (state) {
    case "preparing":
    case "deploying":
      return undefined;
    case "ready":
      if (preview === null) return undefined;
      return {
        text: boundedText(
          [
            `${repo} 部署預覽`,
            `上線：${preview.from}`,
            `目標：${preview.to}`,
            `進行中的工作：${preview.activeWorkIds.join("、") || "無"}`,
            ...preview.titles.map((title) => `• ${title}`),
          ].join("\n"),
        ),
        markup: {
          inline_keyboard: [
            [
              ...(preview.activeWorkIds.length === 0
                ? [{ text: "部署", callback_data: deployConfirmButton }]
                : []),
              { text: "取消", callback_data: deployCancelButton },
            ],
          ],
        },
      };
    case "succeeded":
      return { text: `${repo} 已部署 ${target}。` };
    case "rolledBack":
      return { text: boundedText(`${repo} 部署失敗，已回滾${failureStep}。`) };
    case "failed":
      return { text: boundedText(`${repo} 部署失敗${failureStep}。`) };
    case "cancelled":
      return { text: `${repo} 已取消部署 ${target}。` };
  }
}

export function mergeMessage(update: MergeUpdate): string | undefined {
  const work = `工作 ${shortId(update.workId)}`;
  if (update.state === "requested") return undefined;
  if (update.state === "merged")
    return `${work} 已合併 ${update.commit.slice(0, 8)}。`;
  const reason = {
    notFastForward:
      "預設 branch 已前進。請先將工作 rebase 到最新版本，再用新完成訊息的按鈕合併。",
    commitMismatch: "遠端工作 branch 的最新 commit 已變更。",
    pushFailed: "Git 操作失敗。",
    notConfigured: "機器尚未設定此 repo 的 remote。",
    interrupted: "機器連線中斷，可以再次按下合併。",
  }[update.reason];
  return `${work} 合併失敗。${reason}`;
}

export function eventMessage(
  event: PublishedEvent,
  canMerge = false,
): EventMessage | undefined {
  const work = `工作 ${shortId(event.workId)}`;
  switch (event.type) {
    case "needsDecision": {
      const options = event.options ?? [];
      const choices = options
        .map((option, index) => `${index + 1}. ${clean(option)}`)
        .join("\n");
      return {
        ...richText(
          [
            fixed(`${work} 需要決策。回覆這則訊息即可作答。`),
            agentMarkdown("Agent 提問", event.question),
            ...(choices ? [agentMarkdown(undefined, choices)] : []),
            ...(event.hint ? [agentMarkdown("Agent 提示", event.hint)] : []),
          ],
          event.workId,
        ),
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
        ...richText(
          [
            fixed(
              `${work} 需要核准。\n動作　${actions[kind]}${target ? `\n目標　${target}` : ""}`,
            ),
            agentMarkdown("Agent 理由", event.reason),
          ],
          event.workId,
        ),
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
    case "completed": {
      const { branch, commit, diffStat } = event.output;
      return {
        ...(canMerge
          ? {
              markup: {
                inline_keyboard: [
                  [{ text: "合併到預設 branch", callback_data: mergeButton }],
                ],
              },
            }
          : {}),
        ...richText(
          [
            `${work} 已完成。`,
            branch ? `Branch　${branch}` : "",
            commit ? `Commit　${commit.slice(0, 8)}` : "",
            diffStat
              ? `${diffStat.files} 個檔案，+${diffStat.insertions}／-${diffStat.deletions}`
              : "",
          ]
            .filter(Boolean)
            .map(fixed)
            .concat(agentMarkdown("Agent 摘要", event.summary)),
          event.workId,
        ),
      };
    }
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
