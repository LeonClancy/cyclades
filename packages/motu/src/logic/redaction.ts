const secretPatterns = [
  /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi,
  /\bBearer\s+[^\s"'<>;,]+/gi,
  /\b(?:token|password|passwd|api[_-]?key|secret)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&;'",<>]+)/gi,
  /\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{10,}|AKIA[A-Z0-9]{16})\b/g,
  /\b(?:github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g,
  /(\b[a-z][a-z\d+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
];

export function redact(text: string, values: string[]): string {
  let output = text;
  for (const value of [...new Set(values)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)) {
    output = output.replaceAll(value, "[redacted]");
  }
  for (const pattern of secretPatterns)
    output = output.replace(pattern, "[redacted]");
  return output;
}

// biome-ignore-start lint/suspicious/noControlCharactersInRegex: terminal control sequences must be stripped
const terminalEscape =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[@-~])/g;
// biome-ignore-end lint/suspicious/noControlCharactersInRegex: only the ANSI sequence pattern
export function cleanText(
  text: string,
  secrets: string[],
  { maxBytes = 4096, singleLine = false } = {},
): string {
  const safe = redact(text, secrets)
    .replace(terminalEscape, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: prevent terminal controls crossing the boundary
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ");
  const plain = singleLine ? safe.replace(/[\n\t]/g, " ") : safe;
  const bytes = new TextEncoder().encode(plain);
  return new TextDecoder()
    .decode(bytes.subarray(0, maxBytes))
    .replace(/\uFFFD$/, "");
}

export function auditValue(
  value: unknown,
  secrets: string[],
  depth = 0,
): unknown {
  if (typeof value === "string") return cleanText(value, secrets);
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return value;
  if (depth === 5) return "[truncated]";
  if (Array.isArray(value))
    return value
      .slice(0, 64)
      .map((item: unknown) => auditValue(item, secrets, depth + 1));
  if (typeof value !== "object") return null;
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 64)
      .map(([key, item]) => [
        cleanText(key, secrets, { maxBytes: 200, singleLine: true }),
        /^(?:token|password|passwd|api[_-]?key|secret|authorization)$/i.test(
          key,
        )
          ? "[redacted]"
          : auditValue(item, secrets, depth + 1),
      ]),
  );
}
