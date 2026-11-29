import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { BotPort } from "../control/telegram";
import { readUpdates } from "./updates";

const TokenSchema = z.string().regex(/^\d+:[a-zA-Z0-9_-]+$/);
const ReplySchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error_code: z.int().optional(),
    parameters: z
      .object({ retry_after: z.int().nonnegative().max(2_147_483) })
      .optional(),
  }),
]);
const MessageSchema = z.object({ message_id: z.int().positive() });
const BotSchema = z.object({
  id: z.int().positive(),
  username: z.string().regex(/^[a-zA-Z0-9_]{1,32}$/),
});

type Method =
  | "getMe"
  | "setMyCommands"
  | "getUpdates"
  | "sendMessage"
  | "sendChatAction"
  | "editMessageReplyMarkup"
  | "answerCallbackQuery";

export async function openBotApi(
  tokenFile: string,
  baseUrl = "https://api.telegram.org",
): Promise<BotPort> {
  let token: string;
  try {
    await using file = await open(tokenFile, "r");
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600)
      throw new Error("Invalid Telegram credential permissions.");
    token = TokenSchema.parse((await file.readFile("utf8")).trim());
  } catch {
    throw new Error(
      "Telegram bot credential must be a readable 0600 token file.",
    );
  }

  async function call<T>(
    method: Method,
    body: object,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let lastStatus: number | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      let payload: unknown;
      try {
        const timeout = AbortSignal.timeout(
          method === "getUpdates" ? 35_000 : 10_000,
        );
        response = await fetch(`${baseUrl}/bot${token}/${method}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal:
            signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        });
        lastStatus = response.status;
        payload = await response.json();
      } catch {
        throw new Error(`Telegram ${method} request failed.`);
      }
      const reply = ReplySchema.safeParse(payload);
      if (response.ok && reply.success && reply.data.ok) {
        const result = schema.safeParse(reply.data.result);
        if (result.success) return result.data;
      }
      if (attempt !== 0 || !reply.success || reply.data.ok) break;
      const { error_code, parameters } = reply.data;
      if (response.status !== 429 && error_code !== 429) break;
      if (parameters?.retry_after === undefined) break;
      try {
        await delay(parameters.retry_after * 1_000, undefined, { signal });
      } catch {
        throw new Error(`Telegram ${method} request canceled.`);
      }
    }
    const rejected = new Error(`Telegram ${method} response rejected.`);
    if (lastStatus !== undefined)
      (rejected as Error & { status?: number }).status = lastStatus;
    throw rejected;
  }

  return {
    getMe(signal) {
      return call("getMe", {}, BotSchema, signal);
    },
    async setCommands(commands, signal) {
      await call("setMyCommands", { commands }, z.literal(true), signal);
    },
    async poll(offset, identity, signal) {
      return readUpdates(
        await call(
          "getUpdates",
          {
            offset,
            timeout: 25,
            allowed_updates: ["message", "callback_query"],
          },
          z.array(z.unknown()),
          signal,
        ),
        identity,
      );
    },
    async send(chatId, text, markup, replyToMessageId, options) {
      const base = {
        chat_id: chatId,
        reply_markup: markup,
        reply_parameters:
          replyToMessageId === undefined
            ? undefined
            : { message_id: replyToMessageId },
        link_preview_options: { is_disabled: true },
      };
      try {
        const message = await call(
          "sendMessage",
          {
            ...base,
            text,
            ...(options?.parseMode === undefined
              ? {}
              : { parse_mode: options.parseMode }),
          },
          MessageSchema,
        );
        return message.message_id;
      } catch (error) {
        if (
          options?.parseMode !== undefined &&
          options.fallbackText !== undefined &&
          error instanceof Error &&
          (error as Error & { status?: number }).status === 400
        ) {
          const message = await call(
            "sendMessage",
            { ...base, text: options.fallbackText },
            MessageSchema,
          );
          return message.message_id;
        }
        throw error;
      }
    },
    async sendTyping(chatId, signal) {
      await call(
        "sendChatAction",
        { chat_id: chatId, action: "typing" },
        z.literal(true),
        signal,
      );
    },
    async clearButtons(chatId, messageId) {
      await call(
        "editMessageReplyMarkup",
        {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: { inline_keyboard: [] },
        },
        z.union([z.literal(true), MessageSchema]),
      );
    },
    async answerCallback(id, text) {
      await call(
        "answerCallbackQuery",
        { callback_query_id: id, text },
        z.literal(true),
      );
    },
  };
}
