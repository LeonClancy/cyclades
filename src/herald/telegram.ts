interface Chat {
  id: number;
  type: string;
}

interface MessageRef {
  message_id: number;
  chat: Chat;
  date: number;
}

interface Message extends MessageRef {
  from?: { id: number };
  text?: string;
  reply_to_message?: MessageRef;
}

export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: {
    id: string;
    from: { id: number };
    data?: string;
    message?: MessageRef;
  };
}

export interface ReplyMarkup {
  force_reply?: true;
  inline_keyboard?: { text: string; callback_data: string }[][];
}

type TelegramReply<T> =
  | { ok: true; result: T }
  | { ok: false; error_code?: number; parameters?: { retry_after?: number } };

export class TelegramError extends Error {
  constructor(method: string, readonly code?: number, readonly retryAfter?: number) {
    super(`Telegram ${method} 呼叫失敗`);
  }
}

export class Telegram {
  private writes = Promise.resolve();
  private lastWrite: number | undefined;

  constructor(
    private readonly token: string,
    private readonly request: typeof fetch = fetch,
    private readonly writeIntervalMs = 1000,
  ) {}

  getUpdates(offset: number | undefined, signal: AbortSignal): Promise<Update[]> {
    return this.call("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] }, signal);
  }

  sendMessage(chatId: number, text: string, replyMarkup?: ReplyMarkup): Promise<MessageRef> {
    return this.write(() => this.call("sendMessage", {
      chat_id: chatId, text: truncate(text), reply_markup: replyMarkup, link_preview_options: { is_disabled: true },
    }));
  }

  sendDocument(chatId: number, caption: string, text: string, replyMarkup?: ReplyMarkup): Promise<MessageRef> {
    const body = new FormData();
    body.set("chat_id", String(chatId));
    body.set("caption", caption);
    body.set("document", new Blob([text], { type: "text/plain" }), "work-event.txt");
    if (replyMarkup) body.set("reply_markup", JSON.stringify(replyMarkup));
    return this.write(() => this.call("sendDocument", body));
  }

  markAnswered(chatId: number, messageId: number, text: string, status: string, document: boolean): Promise<unknown> {
    return this.write(() => this.call(document ? "editMessageCaption" : "editMessageText", {
      chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] },
      ...(document ? { caption: `${text}\n\n${status}` }
        : { text: `${text}\n\n${status}`, link_preview_options: { is_disabled: true } }),
    }));
  }

  answerCallback(id: string, text: string): Promise<unknown> {
    return this.call("answerCallbackQuery", { callback_query_id: id, text });
  }

  private write<T>(request: () => Promise<T>): Promise<T> {
    const next = this.writes.then(async () => {
      for (let attempt = 0; ; attempt++) {
        const delay = this.lastWrite === undefined ? 0 : this.lastWrite + this.writeIntervalMs - performance.now();
        if (delay > 0) await Bun.sleep(Math.ceil(delay));
        this.lastWrite = performance.now();
        try {
          return await request();
        } catch (error) {
          if (attempt > 0 || !(error instanceof TelegramError) || error.code !== 429 || !error.retryAfter) throw error;
          await Bun.sleep(error.retryAfter * 1000);
        }
      }
    });
    this.writes = next.then(() => undefined, () => undefined);
    return next;
  }

  private async call<T>(method: string, body: unknown, signal?: AbortSignal): Promise<T> {
    let response: Response;
    let data: TelegramReply<T>;
    try {
      const timeout = AbortSignal.timeout(method === "getUpdates" ? 35_000 : 10_000);
      response = await this.request(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST",
        ...(body instanceof FormData ? { body } : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      data = await response.json() as TelegramReply<T>;
    } catch {
      throw new TelegramError(method);
    }
    if (response.ok && data?.ok === true) return data.result;
    const rejected = data?.ok === false ? data : undefined;
    throw new TelegramError(method, rejected?.error_code ?? response.status, rejected?.parameters?.retry_after);
  }
}

function truncate(text: string, limit = 4096): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "");
  return prefix + "…";
}
