import { ActorSchema, TelegramChatIdSchema } from "@cyclades/contract";
import { z } from "zod";
import type { BotIdentity, Update } from "../control/telegram";

const UserId = z.int().positive();
const MessageId = z.int().positive();
const User = z.object({
  id: UserId,
  is_bot: z.literal(false).optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});
const Chat = z.object({
  id: z.int(),
  type: z.enum(["private", "group", "supergroup"]),
});
const UpdateId = z.object({ update_id: z.int().nonnegative() });
const Callback = z.object({
  id: z.string().min(1),
  from: User,
  message: z.object({
    chat: Chat,
    message_id: MessageId,
  }),
  data: z.string(),
});
const Entity = z.object({
  type: z.string(),
  offset: z.int().nonnegative(),
  length: z.int().positive(),
});
const Message = z.object({
  from: User,
  chat: Chat,
  text: z.string(),
  entities: z.array(Entity).default([]),
  reply_to_message: z
    .object({
      message_id: MessageId,
      from: z.object({ id: UserId }).optional(),
    })
    .optional(),
});
const Payload = z.object({
  callback_query: z.unknown().optional(),
  message: z.unknown().optional(),
});

function displayName(from: z.infer<typeof User>): string {
  const name =
    [from.first_name, from.last_name].filter(Boolean).join(" ") ||
    from.username ||
    "";
  return (
    name
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 128)
      .replace(/[\uD800-\uDBFF]$/, "")
      .toWellFormed() || String(from.id)
  );
}

export function readUpdates(values: unknown[], bot: BotIdentity): Update[] {
  const target = `@${bot.username.toLowerCase()}`;
  return values.flatMap((value): Update[] => {
    const id = UpdateId.safeParse(value);
    if (!id.success) return [];
    const seq = id.data.update_id;
    const payload = Payload.parse(value);
    if (payload.callback_query !== undefined) {
      const callback = Callback.safeParse(payload.callback_query);
      if (!callback.success) return [{ seq }];
      const { from, message, data, id: callbackId } = callback.data;
      const chatKind = message.chat.type === "private" ? "private" : "group";
      if (
        chatKind === "private"
          ? message.chat.id !== from.id
          : message.chat.id >= 0
      )
        return [{ seq }];
      const actor = ActorSchema.parse({
        channel: "telegram",
        account: String(from.id),
      });
      const chatId = TelegramChatIdSchema.parse(String(message.chat.id));
      return [
        {
          seq,
          input: {
            type: "button",
            actor,
            chatId,
            chatKind,
            messageId: message.message_id,
            data,
            callbackId,
          },
        },
      ];
    }

    const message = Message.safeParse(payload.message);
    if (!message.success) return [{ seq }];
    const {
      from,
      chat,
      text,
      entities,
      reply_to_message: reply,
    } = message.data;
    const chatKind = chat.type === "private" ? "private" : "group";
    if (chatKind === "private" ? chat.id !== from.id : chat.id >= 0)
      return [{ seq }];

    const command = /^(\/[^\s@]+)@([a-z0-9_]+)(?=\s|$)/i.exec(text.trimStart());
    if (command !== null && `@${command[2]?.toLowerCase()}` !== target)
      return [{ seq }];
    // Bot API offsets and JavaScript slices both use UTF-16 code units.
    const mentioned = entities.some(
      ({ type, offset, length }) =>
        type === "mention" &&
        text.slice(offset, offset + length).toLowerCase() === target,
    );
    const actor = ActorSchema.parse({
      channel: "telegram",
      account: String(from.id),
    });
    const chatId = TelegramChatIdSchema.parse(String(chat.id));
    return [
      {
        seq,
        input: {
          type: "message",
          actor,
          chatId,
          chatKind,
          text:
            command === null
              ? text
              : `${command[1]}${text.trimStart().slice(command[0].length)}`,
          speaker: displayName(from),
          mentioned,
          repliedToBot: reply?.from?.id === bot.id,
          replyToMessageId: reply?.message_id,
        },
      },
    ];
  });
}
