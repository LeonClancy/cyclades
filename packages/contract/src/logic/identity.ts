import { z } from "zod";
import { MachineNameSchema } from "./execution";

export const TelegramChannelSchema = z.literal("telegram");
export const TelegramAccountSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/)
  .brand<"TelegramAccount">();
export type TelegramAccount = z.infer<typeof TelegramAccountSchema>;

export const IdentityBindingSchema = z.strictObject({
  channel: TelegramChannelSchema,
  bot: MachineNameSchema,
  account: TelegramAccountSchema,
  createdAt: z.iso.datetime(),
});
export type IdentityBinding = z.infer<typeof IdentityBindingSchema>;
