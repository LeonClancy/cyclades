import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { MachineNameSchema } from "@cyclades/contract";
import { z } from "zod";

const AbsolutePathSchema = z.string().refine(isAbsolute);
export const TelegramConfigSchema = z.strictObject({
  delosUrl: z.url({ protocol: /^wss?$/ }),
  delosTokenFile: AbsolutePathSchema,
  botTokenFile: AbsolutePathSchema,
  bot: MachineNameSchema,
  dataDir: AbsolutePathSchema,
});
export type TelegramConfig = z.infer<typeof TelegramConfigSchema>;

export async function readConfig(args: string[]): Promise<TelegramConfig> {
  const { values } = parseArgs({
    args,
    options: { config: { type: "string" } },
  });
  const path = z.string().min(1).parse(values.config);
  const input: unknown = await Bun.file(path).json();
  return TelegramConfigSchema.parse(input);
}
