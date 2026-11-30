export function parseGeminiOutput<T>(
  text: string,
  decode: (json: unknown) => T | undefined,
) {
  const trimmed = text.trim();
  if (!trimmed) return { type: "failed", reason: "executionError" } as const;
  const fenced = /(?:^|\n)```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i.exec(trimmed);
  const result = parseJson(fenced?.[1] ?? trimmed, decode);
  if (result !== undefined) return result;

  if (trimmed.endsWith("}")) {
    for (
      let start = trimmed.lastIndexOf("{");
      start > 0;
      start = trimmed.lastIndexOf("{", start - 1)
    ) {
      const result = parseJson(trimmed.slice(start), decode);
      if (result !== undefined) return result;
    }
  }
  return { type: "decision", question: trimmed } as const;
}

function parseJson<T>(text: string, decode: (json: unknown) => T | undefined) {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  return decode(json);
}
