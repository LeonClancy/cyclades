import { setTimeout as delay } from "node:timers/promises";
import type { ApprovalAnswer } from "../contract";
import type { Delos, RecordedEvent } from "../delos";
import type { Navarch } from "./navarch";
import type { Narrator } from "./narrator";
import { TelegramError, type ReplyMarkup, type Telegram, type Update } from "./telegram";
import { workMessage } from "./work-message";

const choices = { allow: "允許", deny: "拒絕", stop: "停止" } as const;

interface Display {
  text: string;
  document: boolean;
}

interface Approval {
  workId: string;
  approvalId: string;
  display: Display;
}

interface Question {
  workId: string;
  seq: number;
  options: ReadonlyMap<string, string>;
  display?: Display;
}

export class Herald {
  private readonly cursors: Map<string, number>;
  private readonly questions = new Map<number, Question>();
  private readonly buttons = new Map<number, Approval>();
  private readonly edits = new Map<number, Display & { status: string }>();
  private incognito = false;
  private conversation = Promise.resolve();
  private offset?: number;

  constructor(
    private readonly telegram: Telegram,
    private readonly userId: number,
    private readonly delos: Delos,
    private readonly navarch: Pick<Navarch, "respond" | "close" | "discardIncognito">,
    private readonly narrator: Narrator,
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
      const status = callback.message.date === 0
        ? "這則訊息已失效。"
        : await this.handleButton(messageId, callback.data);
      await this.telegram.answerCallback(callback.id, status);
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
    const reply = message.reply_to_message;
    const question = reply && this.questions.get(reply.message_id);
    if (question && reply?.chat.id === this.userId) {
      const status = await this.answerDecision(reply.message_id, question, text);
      if (status !== "已回答") await this.telegram.sendMessage(this.userId, status);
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

  private async handleButton(messageId: number, data: string | undefined): Promise<string> {
    const question = this.questions.get(messageId);
    if (question) {
      const option = data === undefined ? undefined : question.options.get(data);
      return option === undefined ? "這個選項已失效。" : this.answerDecision(messageId, question, option);
    }
    const approval = this.buttons.get(messageId);
    const [id, answer, extra] = data?.split(":") ?? [];
    if (!approval || approval.approvalId !== id || extra !== undefined || !isAnswer(answer)) return "這筆核准已失效。";
    let status = "已處理或已失效";
    try {
      if (await this.delos.answerApprovalButton(approval.workId, id, answer)) status = `已處理（${choices[answer]}）`;
    } catch {
      status = "已處理，motu 未確認執行結果";
      this.audit("approvalDispatchFailed");
    }
    for (const [id, pending] of this.buttons) {
      if (pending.workId !== approval.workId || pending.approvalId !== approval.approvalId) continue;
      this.edits.set(id, { ...pending.display, status });
      this.buttons.delete(id);
    }
    return status;
  }

  private async answerDecision(messageId: number, question: Question, text: string): Promise<string> {
    const { workId, seq, display } = question;
    let status: string;
    let notice: string;
    try {
      const accepted = await this.delos.replyToDecision({ workId, seq, text });
      notice = accepted ? "已回答" : "這則提問已處理或已失效。";
      const answer = text.length <= 240 ? text : text.slice(0, 239).replace(/[\uD800-\uDBFF]$/, "") + "…";
      status = accepted ? `已回答：${answer}` : notice;
    } catch {
      notice = "motu 未確認收到這則回答。";
      status = notice;
      this.audit("decisionDispatchFailed");
    }
    if (display) {
      this.edits.set(messageId, { ...display, status });
      question.display = undefined;
    }
    return notice;
  }

  private async flushEdits(): Promise<void> {
    for (const [messageId, { text, status, document }] of this.edits) {
      try {
        await this.telegram.markAnswered(this.userId, messageId, text, status, document);
        this.edits.delete(messageId);
      } catch (error) {
        if (error instanceof TelegramError && [400, 403].includes(error.code ?? 0)) this.edits.delete(messageId);
        this.audit("messageEditFailed");
      }
    }
  }

  private async deliver(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.flushEdits();
        for (const { workId, repo } of this.delos.listWorks()) {
          for (const record of this.delos.eventsAfter(workId, this.cursors.get(workId) ?? 0)) {
            if (signal.aborted) return;
            await this.deliverEvent(repo, record, signal);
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

  private async deliverEvent(repo: string, { seq, event }: RecordedEvent, signal: AbortSignal): Promise<void> {
    const { workId } = event;
    switch (event.type) {
      case "needsDecision":
        if (!this.delos.decisionPending(workId, seq)) return;
        break;
      case "needsApproval":
      case "approvalExpired":
        if (!this.delos.approvalPending(workId, event.approvalId)) return;
        break;
      case "completed":
      case "failed":
        break;
      case "stopped":
        await this.telegram.sendMessage(this.userId, `[${repo} ${workId.slice(0, 8)}] 工作已停止。`);
        return;
      default:
        return;
    }
    const intro = await this.narrator(repo, event, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (event.type === "needsDecision" && !this.delos.decisionPending(workId, seq)) return;
    if ((event.type === "needsApproval" || event.type === "approvalExpired") && !this.delos.approvalPending(workId, event.approvalId)) return;

    const rendered = workMessage(repo, event, intro);
    const document = rendered.text.length > 3800;
    const text = document ? rendered.caption : rendered.text;
    let markup: ReplyMarkup | undefined;
    const options = new Map<string, string>();
    if (event.type === "needsDecision") {
      if (event.options?.length) {
        const code = crypto.randomUUID();
        event.options.forEach((option, index) => options.set(`d:${code}:${index}`, option));
        markup = { inline_keyboard: [...options].map(([callback_data, text]) => [{ text, callback_data }]) };
      } else {
        markup = { force_reply: true };
      }
    } else if (event.type === "needsApproval" || event.type === "approvalExpired") {
      markup = { inline_keyboard: [Object.entries(choices).map(([answer, text]) => ({
        text, callback_data: `${event.approvalId}:${answer}`,
      }))] };
    }

    const { message_id: messageId } = await (document
      ? this.telegram.sendDocument(this.userId, text, rendered.raw, markup)
      : this.telegram.sendMessage(this.userId, text, markup));
    const display = { text, document };
    if (event.type === "needsDecision") {
      this.questions.set(messageId, { workId, seq, options, display });
    } else if (event.type === "needsApproval" || event.type === "approvalExpired") {
      if (this.delos.approvalPending(workId, event.approvalId)) {
        this.buttons.set(messageId, { workId, approvalId: event.approvalId, display });
      } else {
        this.edits.set(messageId, { ...display, status: "已處理或已失效" });
      }
    }
    this.audit("eventSent");
  }
}

function isAnswer(value: string | undefined): value is ApprovalAnswer {
  return value === "allow" || value === "deny" || value === "stop";
}
