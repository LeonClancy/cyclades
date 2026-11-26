import { setTimeout as delay } from "node:timers/promises";
import type { ApprovalAnswer } from "../contract";
import type { Delos, RecordedEvent } from "../delos";
import type { Navarch } from "./navarch";
import { TelegramError, type Telegram, type Update } from "./telegram";

const choices = { allow: "允許", deny: "拒絕", stop: "停止" } as const;

interface Approval {
  workId: string;
  approvalId: string;
  text: string;
  document: boolean;
  status?: string;
}

export class Herald {
  private readonly cursors: Map<string, number>;
  private readonly questions = new Map<number, { workId: string; seq: number }>();
  private readonly buttons = new Map<number, Approval>();
  private incognito = false;
  private conversation = Promise.resolve();
  private offset?: number;

  constructor(
    private readonly telegram: Telegram,
    private readonly userId: number,
    private readonly delos: Delos,
    private readonly navarch: Pick<Navarch, "respond" | "close" | "discardIncognito">,
    private readonly log: (line: string) => void = console.log,
  ) {
    this.cursors = new Map(delos.listWorks().map(({ workId, lastSeq }) => [workId, lastSeq]));
  }

  async run(signal: AbortSignal): Promise<void> {
    try {
      await Promise.all([
        this.poll(signal),
        this.deliver(signal),
      ]);
    } finally {
      this.navarch.close();
      await this.conversation;
    }
  }

  private audit(type: string): void {
    this.log(`${new Date().toISOString()} ${type}`);
  }

  private async poll(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const updates = await this.telegram.getUpdates(this.offset, signal);
        for (const update of updates) {
          if (signal.aborted) return;
          if (this.offset !== undefined && update.update_id < this.offset) continue;
          try {
            await this.handle(update, signal);
          } catch {
            this.audit("updateFailed");
          }
          this.offset = update.update_id + 1;
        }
      } catch (error) {
        if (signal.aborted) return;
        this.audit("pollFailed");
        const seconds = error instanceof TelegramError ? error.retryAfter ?? 1 : 1;
        await delay(seconds * 1000, undefined, { signal }).catch(() => {});
      }
    }
  }

  private async handle({ message, callback_query: callback }: Update, signal: AbortSignal): Promise<void> {
    if (callback) {
      if (callback.from.id !== this.userId || callback.message?.chat.type !== "private" || callback.message.chat.id !== this.userId) {
        this.audit("ignoredCallback");
        return;
      }
      const messageId = callback.message.message_id;
      const approval = this.buttons.get(messageId);
      const [id, answer, extra] = callback.data?.split(":") ?? [];
      if (!approval || approval.approvalId !== id || extra !== undefined || !isAnswer(answer) || callback.message.date === 0) {
        await this.telegram.answerCallback(callback.id, "這筆核准已失效。");
        return;
      }
      let status = "已處理或已失效";
      try {
        if (await this.delos.answerApprovalButton(approval.workId, id, answer)) status = `已處理（${choices[answer]}）`;
      } catch {
        status = "已處理，motu 未確認執行結果";
        this.audit("approvalDispatchFailed");
      }
      approval.status ??= status;
      await this.telegram.answerCallback(callback.id, approval.status);
      return;
    }
    if (!message) return;
    if (message.from?.id !== this.userId || message.chat.type !== "private" || message.chat.id !== this.userId) {
      this.audit("ignoredMessage");
      return;
    }
    const text = message.text?.trim();
    if (!text) return;
    if (text === "/incognito on" || text === "/incognito off") {
      this.incognito = text.endsWith(" on");
      if (!this.incognito) this.conversation = this.conversation.then(() => this.navarch.discardIncognito());
      this.delos.recordHerald(this.incognito ? "incognitoOn" : "incognitoOff");
      await this.telegram.sendMessage(this.userId, this.incognito ? "無痕模式已開啟。" : "無痕模式已關閉。");
      return;
    }
    const question = message.reply_to_message && this.questions.get(message.reply_to_message.message_id);
    if (question && message.reply_to_message?.chat.id === this.userId) {
      try {
        if (await this.delos.replyToDecision({ ...question, text })) return;
        await this.telegram.sendMessage(this.userId, "這則提問已處理或已失效。");
      } catch {
        this.audit("decisionDispatchFailed");
        await this.telegram.sendMessage(this.userId, "motu 未確認收到這則回答。");
      }
      return;
    }
    const incognito = this.incognito;
    this.delos.recordHerald("navarchMessage");
    this.conversation = this.conversation.then(async () => {
      if (signal.aborted) return;
      let answer: string;
      try {
        answer = await this.navarch.respond(text, incognito);
      } catch {
        this.audit("navarchFailed");
        answer = "Navarch 暫時無法回覆。";
      }
      if (!signal.aborted) await this.telegram.sendMessage(this.userId, answer);
    }).catch(() => this.audit("navarchDeliveryFailed"));
  }

  private async deliver(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for (const [messageId, approval] of this.buttons) {
          if (!approval.status) continue;
          try {
            await this.telegram.markApproval(this.userId, messageId, approval.text, approval.status, approval.document);
            this.buttons.delete(messageId);
          } catch (error) {
            if (error instanceof TelegramError && [400, 403].includes(error.code ?? 0)) this.buttons.delete(messageId);
            this.audit("approvalEditFailed");
          }
        }
        for (const { workId, repo } of this.delos.listWorks()) {
          for (const record of this.delos.eventsAfter(workId, this.cursors.get(workId) ?? 0)) {
            if (signal.aborted) return;
            await this.deliverEvent(repo, record);
            this.cursors.set(workId, record.seq);
          }
        }
      } catch {
        this.audit("eventDeliveryFailed");
        await delay(1000, undefined, { signal }).catch(() => {});
      }
      // shortcut: polling per work while the registry is small, add a shared delivery cursor if needed.
      await delay(250, undefined, { signal }).catch(() => {});
    }
  }

  private async deliverEvent(repo: string, { seq, event }: RecordedEvent): Promise<void> {
    const { workId } = event;
    const label = `[${repo} ${workId.slice(0, 8)}]`;
    switch (event.type) {
      case "needsDecision": {
        if (!this.delos.decisionPending(workId, seq)) return;
        const text = [`${label} 需要你的決定`, event.question, event.options?.join("／"), event.hint].filter(Boolean).join("\n");
        const message = await this.telegram.sendMessage(this.userId, text, { force_reply: true });
        this.questions.set(message.message_id, { workId, seq });
        return;
      }
      case "needsApproval":
      case "approvalExpired": {
        const { approvalId, action } = event;
        if (!this.delos.approvalPending(workId, approvalId)) return;
        const title = event.type === "approvalExpired" ? "核准逾時，可決定是否重試" : "需要你的核准";
        const existing = [...this.buttons.values()].some((approval) => approval.approvalId === approvalId);
        if (existing) {
          if (event.type === "approvalExpired") await this.telegram.sendMessage(this.userId, `${label} ${title}。請使用原訊息的按鈕。`);
          return;
        }
        const reason = event.type === "needsApproval" ? event.reason : undefined;
        const text = [`${label} ${title}`, action.kind, action.command, action.path, action.domain, action.branch,
          reason && `Claude 提供的理由：${reason}`].filter(Boolean).join("\n");
        const keyboard = Object.entries(choices).map(([answer, text]) => ({ text, callback_data: `${approvalId}:${answer}` }));
        const markup = { inline_keyboard: [keyboard] };
        const document = text.length > 4000;
        const caption = `${label} ${title}\n完整動作見附件。`;
        const message = await (document
          ? this.telegram.sendApprovalDocument(this.userId, caption, text, markup)
          : this.telegram.sendMessage(this.userId, text, markup));
        this.buttons.set(message.message_id, { workId, approvalId, text: document ? caption : text, document });
        return;
      }
      case "completed":
        await this.telegram.sendMessage(this.userId, `${label} 已完成\n${event.summary}`);
        return;
      case "failed":
        await this.telegram.sendMessage(this.userId, `${label} 工作失敗\n${event.detail}`);
        return;
      case "stopped":
        await this.telegram.sendMessage(this.userId, `${label} 工作已停止。`);
    }
  }
}

function isAnswer(value: string | undefined): value is ApprovalAnswer {
  return value === "allow" || value === "deny" || value === "stop";
}
