import { ActorSchema } from "@cyclades/contract";
import { z } from "zod";
import type { Update } from "../control/telegram";

const UserId = z.int().positive();
const MessageId = z.int().positive();
const User = z.object({ id: UserId, is_bot: z.literal(false).optional() });
const Chat = z.object({ id: UserId, type: z.literal("private") });
const UpdateId = z.object({ update_id: z.int().nonnegative() });
const Callback = z.object({
  id: z.string().min(1),
  from: User,
  message: z.object({ chat: Chat, message_id: MessageId }),
  data: z.string(),
});
const Message = z.object({
  from: User,
  chat: Chat,
  text: z.string(),
  reply_to_message: z.object({ message_id: MessageId }).optional(),
});
const Payload = z.object({
  callback_query: z.unknown().optional(),
  message: z.unknown().optional(),
});

export function readUpdates(values: unknown[]): Update[] {
  return values.flatMap((value) => {
    const id = UpdateId.safeParse(value);
    if (!id.success) return [];
    const seq = id.data.update_id;
    const payload = Payload.parse(value);
    const callback = Callback.safeParse(payload.callback_query);
    if (callback.success) {
      const { from, message, data, id: callbackId } = callback.data;
      if (message.chat.id !== from.id) return [{ seq }];
      const actor = ActorSchema.parse({
        channel: "telegram",
        account: String(from.id),
      });
      return [
        {
          seq,
          input: {
            type: "button",
            actor,
            messageId: message.message_id,
            data,
            callbackId,
          },
        },
      ];
    }
    const message = Message.safeParse(payload.message);
    if (!message.success || message.data.chat.id !== message.data.from.id)
      return [{ seq }];
    const { from, text, reply_to_message: reply } = message.data;
    const actor = ActorSchema.parse({
      channel: "telegram",
      account: String(from.id),
    });
    return [
      {
        seq,
        input:
          reply === undefined
            ? { type: "command", actor, text }
            : { type: "reply", actor, text, messageId: reply.message_id },
      },
    ];
  });
}
