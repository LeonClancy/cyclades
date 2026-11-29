export function parseGeminiOutput<T>(
  text: string,
  decode: (json: unknown) => T | undefined,
) {
  const trimmed = text.trim();
  if (!trimmed) return { type: "failed", reason: "executionError" } as const;
  const fenced = /(?:^|\n)```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i.exec(trimmed);
  try {
    const json: unknown = JSON.parse(fenced?.[1] ?? trimmed);
    const result = decode(json);
    if (result !== undefined) return result;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { type: "decision", question: trimmed } as const;
}
