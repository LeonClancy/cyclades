export type FormattedMessage = {
  html: string;
  plain: string;
};

type Block =
  | { kind: "code"; lang?: string | undefined; lines: string[] }
  | { kind: "table"; rows: string[][] }
  | { kind: "quote"; lines: string[] }
  | { kind: "heading"; text: string }
  | { kind: "rule" }
  | { kind: "list"; indent: number; bullet: string; text: string }
  | { kind: "line"; text: string }
  | { kind: "blank" };

const ESCAPABLE = new Set([
  "\\",
  "*",
  "_",
  "`",
  "~",
  "[",
  "]",
  "(",
  ")",
  "<",
  ">",
  "#",
  "-",
  "+",
  "=",
  "|",
  ".",
  "!",
]);

function cleanMarkdown(text: string): string {
  return (
    text
      .replace(/\r\n?/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove ANSI escape sequences from agent text
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: keep readable newlines and tabs while removing other controls
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
  );
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replaceAll('"', "&quot;");
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function isSafeHttpUrl(raw: string): boolean {
  if (!/^https?:\/\/[^\s<>"]+$/i.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function findMatchingCodeEnd(
  text: string,
  start: number,
  ticks: number,
): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (run === ticks) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function findClosingDelimiter(
  text: string,
  from: number,
  delim: string,
  wordBoundary: boolean,
): number {
  let i = from;
  while (i <= text.length - delim.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const end = findMatchingCodeEnd(text, i + ticks, ticks);
      i = end >= 0 ? end + ticks : i + ticks;
      continue;
    }
    if (text.startsWith(delim, i)) {
      const prev = text[i - 1];
      const next = text[i + delim.length];
      // Do not close single * or _ inside a double delimiter run.
      const singleInDouble =
        delim.length === 1 && (prev === delim || next === delim);
      const validBoundary = !wordBoundary || !isWordChar(next);
      if (
        !singleInDouble &&
        validBoundary &&
        prev !== " " &&
        prev !== "\t" &&
        i > from
      ) {
        return i;
      }
    }
    i++;
  }
  return -1;
}

function parseLink(
  text: string,
  start: number,
): { label: string; url: string; end: number } | undefined {
  // Find matching ']' supporting nested [...] and inline code.
  let i = start + 1;
  let brackets = 1;
  while (i < text.length && brackets > 0) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const end = findMatchingCodeEnd(text, i + ticks, ticks);
      i = end >= 0 ? end + ticks : i + ticks;
      continue;
    }
    if (ch === "[") brackets++;
    else if (ch === "]") brackets--;
    i++;
  }
  if (brackets !== 0) return undefined;
  const labelEnd = i - 1;
  if (text[i] !== "(") return undefined;
  i++;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  let url = "";
  if (text[i] === "<") {
    const closeAngle = text.indexOf(">", i + 1);
    if (closeAngle < 0) return undefined;
    url = text.slice(i + 1, closeAngle).trim();
    i = closeAngle + 1;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (text[i] !== ")") return undefined;
    i++;
  } else {
    const urlStart = i;
    let parens = 1;
    while (i < text.length && parens > 0) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "(") parens++;
      else if (ch === ")") parens--;
      else if (ch === "\n") return undefined;
      i++;
    }
    if (parens !== 0) return undefined;
    url = text.slice(urlStart, i - 1).trim();
    // Strip optional Markdown link title: (https://example.com "title")
    const titleSplit = /^(\S+)\s+(?:"[^"]*"|'[^']*')$/.exec(url);
    if (titleSplit?.[1] !== undefined) url = titleSplit[1];
  }
  if (!isSafeHttpUrl(url)) return undefined;
  const label = text.slice(start + 1, labelEnd);
  if (label.trim() === "") return undefined;
  return { label, url, end: i };
}

function formatInline(
  text: string,
  options: { allowLinks?: boolean } = {},
): string {
  const allowLinks = options.allowLinks !== false;
  let out = "";
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // Backslash escape
    if (
      ch === "\\" &&
      i + 1 < text.length &&
      ESCAPABLE.has(text[i + 1] ?? "")
    ) {
      out += escapeHtml(text[i + 1] ?? "");
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const end = findMatchingCodeEnd(text, i + ticks, ticks);
      if (end >= 0) {
        let content = text.slice(i + ticks, end);
        if (
          content.length >= 2 &&
          content.startsWith(" ") &&
          content.endsWith(" ") &&
          content.trim() !== ""
        ) {
          content = content.slice(1, -1);
        }
        out += `<code>${escapeHtml(content)}</code>`;
        i = end + ticks;
        continue;
      }
      out += "`".repeat(ticks);
      i += ticks;
      continue;
    }

    // Autolink <https://...>
    if (allowLinks && ch === "<") {
      const close = text.indexOf(">", i + 1);
      if (close > i + 1) {
        const candidate = text.slice(i + 1, close);
        if (isSafeHttpUrl(candidate)) {
          out += `<a href="${escapeAttr(candidate)}">${escapeHtml(candidate)}</a>`;
          i = close + 1;
          continue;
        }
      }
    }

    // Markdown image ![alt](url) -> link (Telegram text messages cannot embed inline images)
    if (allowLinks && ch === "!" && text[i + 1] === "[") {
      const link = parseLink(text, i + 1);
      if (link !== undefined) {
        out += `<a href="${escapeAttr(link.url)}">${formatInline(link.label, { allowLinks: false })}</a>`;
        i = link.end;
        continue;
      }
    }

    // Markdown link [label](url)
    if (allowLinks && ch === "[") {
      const link = parseLink(text, i);
      if (link !== undefined) {
        out += `<a href="${escapeAttr(link.url)}">${formatInline(link.label, { allowLinks: false })}</a>`;
        i = link.end;
        continue;
      }
    }

    // Bold + italic ***...***
    if (text.startsWith("***", i)) {
      const next = text[i + 3];
      if (next !== undefined && next !== " " && next !== "\t" && next !== "*") {
        const end = findClosingDelimiter(text, i + 3, "***", false);
        if (end > i + 3) {
          out += `<b><i>${formatInline(text.slice(i + 3, end), options)}</i></b>`;
          i = end + 3;
          continue;
        }
      }
    }

    // Bold **...** or __...__
    if (text.startsWith("**", i) || text.startsWith("__", i)) {
      const delim = text.slice(i, i + 2);
      const wordBoundary = delim === "__";
      const prev = text[i - 1];
      const next = text[i + 2];
      if (
        (!wordBoundary || !isWordChar(prev)) &&
        next !== undefined &&
        next !== " " &&
        next !== "\t" &&
        next !== delim[0]
      ) {
        const end = findClosingDelimiter(text, i + 2, delim, wordBoundary);
        if (end > i + 2) {
          out += `<b>${formatInline(text.slice(i + 2, end), options)}</b>`;
          i = end + 2;
          continue;
        }
      }
    }

    // Strikethrough ~~...~~
    if (text.startsWith("~~", i)) {
      const next = text[i + 2];
      if (next !== undefined && next !== " " && next !== "\t" && next !== "~") {
        const end = findClosingDelimiter(text, i + 2, "~~", false);
        if (end > i + 2) {
          out += `<s>${formatInline(text.slice(i + 2, end), options)}</s>`;
          i = end + 2;
          continue;
        }
      }
    }

    // Italic *...* or _..._
    if (ch === "*" || ch === "_") {
      const wordBoundary = ch === "_";
      const prev = text[i - 1];
      const next = text[i + 1];
      if (
        (!wordBoundary || !isWordChar(prev)) &&
        next !== undefined &&
        next !== " " &&
        next !== "\t" &&
        next !== ch
      ) {
        const end = findClosingDelimiter(text, i + 1, ch, wordBoundary);
        if (end > i + 1) {
          out += `<i>${formatInline(text.slice(i + 1, end), options)}</i>`;
          i = end + 1;
          continue;
        }
      }
    }

    out += escapeHtml(ch ?? "");
    i++;
  }

  return out;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return (
    cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))
  );
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff);
    width += wide ? 2 : 1;
  }
  return width;
}

function stripInlineForTable(cell: string): string {
  return cell
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1");
}

function formatTableLines(rows: string[][]): string[] {
  const normalized = rows.map((row) => row.map(stripInlineForTable));
  const cols = Math.max(...normalized.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, c) =>
    Math.max(1, ...normalized.map((r) => displayWidth(r[c] ?? ""))),
  );
  const pad = (value: string, target: number) =>
    value + " ".repeat(Math.max(0, target - displayWidth(value)));
  const lines = normalized.map((row) =>
    widths.map((w, c) => pad(row[c] ?? "", w)).join(" | "),
  );
  if (lines.length >= 2) {
    const divider = widths.map((w) => "-".repeat(w)).join("-+-");
    lines.splice(1, 0, divider);
  }
  return lines;
}

function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // Fenced code block
    const fence = /^(\s*)(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (fence !== null) {
      const marker = fence[2] ?? "```";
      const fenceChar = marker[0] ?? "`";
      const fenceLen = marker.length;
      const rawLang = (fence[3] ?? "").trim().split(/\s+/)[0] ?? "";
      const lang = /^[a-zA-Z0-9_+#.-]{1,32}$/.test(rawLang)
        ? rawLang
        : undefined;
      const codeLines: string[] = [];
      i++;
      const closing = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closing.test(lines[i] ?? "")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", lang, lines: codeLines });
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      blocks.push({ kind: "blank" });
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }

    // Markdown table (header + separator)
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1] ?? "")
    ) {
      const rows: string[][] = [splitTableRow(line)];
      i += 2;
      while (
        i < lines.length &&
        (lines[i] ?? "").trim() !== "" &&
        (lines[i] ?? "").includes("|")
      ) {
        rows.push(splitTableRow(lines[i] ?? ""));
        i++;
      }
      blocks.push({ kind: "table", rows });
      continue;
    }

    // Heading (# .. ######)
    const heading = /^\s*#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (heading?.[1] !== undefined) {
      blocks.push({ kind: "heading", text: heading[1].trim() });
      i++;
      continue;
    }

    // Blockquote (> ...)
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ kind: "quote", lines: quoteLines });
      continue;
    }

    // Unordered list (* / - / +), including task list checkboxes
    const unordered = /^(\s*)[*+-]\s+(.+)$/.exec(line);
    if (unordered !== null) {
      const spaces = (unordered[1] ?? "").replaceAll("\t", "  ").length;
      const level = Math.min(2, Math.ceil(spaces / 2));
      let itemText = unordered[2] ?? "";
      let bullet = level === 0 ? "•" : level === 1 ? "◦" : "▪";
      const task = /^\[([ xX])\]\s+(.+)$/.exec(itemText);
      if (task?.[1] !== undefined && task[2] !== undefined) {
        bullet = task[1] === " " ? "☐" : "☑";
        itemText = task[2];
      }
      blocks.push({
        kind: "list",
        indent: level * 2,
        bullet,
        text: itemText,
      });
      i++;
      continue;
    }

    // Ordered list (1. ...)
    const ordered = /^(\s*)(\d+)\.\s+(.+)$/.exec(line);
    if (ordered !== null) {
      const spaces = (ordered[1] ?? "").replaceAll("\t", "  ").length;
      const level = Math.min(2, Math.ceil(spaces / 2));
      blocks.push({
        kind: "list",
        indent: level * 2,
        bullet: `${ordered[2]}.`,
        text: ordered[3] ?? "",
      });
      i++;
      continue;
    }

    blocks.push({ kind: "line", text: line });
    i++;
  }

  return blocks;
}

function renderCodeBlock(lines: string[], lang?: string): FormattedMessage {
  const plain = lines.join("\n");
  const escaped = escapeHtml(plain);
  const html =
    lang === undefined
      ? `<pre>${escaped}</pre>`
      : `<pre><code class="language-${lang}">${escaped}</code></pre>`;
  return { html, plain };
}

function renderQuoteBlock(lines: string[]): FormattedMessage {
  const htmlLines = lines.map((l) => formatInline(l));
  const plainLines = lines.map((l) => `> ${l}`);
  return {
    html: `<blockquote>${htmlLines.join("\n")}</blockquote>`,
    plain: plainLines.join("\n"),
  };
}

function wrapHeading(text: string): string {
  const inner = formatInline(text).replaceAll("<b>", "").replaceAll("</b>", "");
  return `<b>${inner}</b>`;
}

function renderBlock(block: Block): FormattedMessage {
  switch (block.kind) {
    case "blank":
      return { html: "", plain: "" };
    case "rule":
      return { html: "────────", plain: "────────" };
    case "heading":
      return { html: wrapHeading(block.text), plain: block.text };
    case "list": {
      const prefix = `${" ".repeat(block.indent)}${block.bullet} `;
      return {
        html: `${prefix}${formatInline(block.text)}`,
        plain: `${prefix}${block.text}`,
      };
    }
    case "line":
      return { html: formatInline(block.text), plain: block.text };
    case "code":
      return renderCodeBlock(block.lines, block.lang);
    case "table":
      return renderCodeBlock(formatTableLines(block.rows));
    case "quote":
      return renderQuoteBlock(block.lines);
  }
}

export function renderedTelegramLength(html: string): number {
  return html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&").length;
}

function sliceSafely(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = maxLen;
    // Avoid splitting a UTF-16 surrogate pair.
    if (/[\uD800-\uDBFF]$/.test(rest.slice(0, cut))) cut--;
    if (cut <= 0) cut = Math.min(2, rest.length);
    // Prefer breaking at whitespace when near the end.
    const space = rest.lastIndexOf(" ", cut);
    if (space > Math.floor(maxLen * 0.6)) cut = space;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

function splitOversizedBlock(block: Block, limit: number): FormattedMessage[] {
  const rendered = renderBlock(block);
  if (
    renderedTelegramLength(rendered.html) <= limit &&
    rendered.plain.length <= limit
  ) {
    return [rendered];
  }

  if (block.kind === "code" || block.kind === "table") {
    const rawLines =
      block.kind === "table" ? formatTableLines(block.rows) : block.lines;
    const lang = block.kind === "code" ? block.lang : undefined;
    const chunks: FormattedMessage[] = [];
    let current: string[] = [];
    let currentLen = 0;
    const flush = () => {
      if (current.length === 0) return;
      chunks.push(renderCodeBlock(current, lang));
      current = [];
      currentLen = 0;
    };
    for (const line of rawLines) {
      for (const piece of sliceSafely(line, limit)) {
        const added = current.length === 0 ? piece.length : piece.length + 1;
        if (current.length > 0 && currentLen + added > limit) flush();
        current.push(piece);
        currentLen += current.length === 1 ? piece.length : piece.length + 1;
      }
    }
    flush();
    return chunks;
  }

  if (block.kind === "quote") {
    const chunks: FormattedMessage[] = [];
    let current: string[] = [];
    const flush = () => {
      if (current.length === 0) return;
      chunks.push(renderQuoteBlock(current));
      current = [];
    };
    for (const line of block.lines) {
      for (const piece of sliceSafely(line, Math.max(1, limit - 2))) {
        const candidate = renderQuoteBlock([...current, piece]);
        if (
          current.length > 0 &&
          (renderedTelegramLength(candidate.html) > limit ||
            candidate.plain.length > limit)
        ) {
          flush();
        }
        current.push(piece);
      }
    }
    flush();
    return chunks;
  }

  // Long heading, list item, or paragraph line: split raw text before inline formatting.
  const prefix =
    block.kind === "list" ? `${" ".repeat(block.indent)}${block.bullet} ` : "";
  const raw =
    block.kind === "heading" || block.kind === "list" || block.kind === "line"
      ? block.text
      : rendered.plain;
  return sliceSafely(raw, Math.max(1, limit - prefix.length)).map(
    (piece, index) => {
      const lead = index === 0 ? prefix : " ".repeat(prefix.length);
      if (block.kind === "heading") {
        return {
          html: wrapHeading(piece),
          plain: piece,
        };
      }
      return {
        html: `${lead}${formatInline(piece)}`,
        plain: `${lead}${piece}`,
      };
    },
  );
}

export function markdownToTelegramHtml(markdown: string): string {
  const cleaned = cleanMarkdown(markdown);
  return parseBlocks(cleaned)
    .map((block) => renderBlock(block).html)
    .join("\n");
}

export function formatTelegramMessages(
  markdown: string,
  limit = 4096,
): FormattedMessage[] {
  const cleaned = cleanMarkdown(markdown).trim();
  if (cleaned === "") return [];
  const pieces = parseBlocks(cleaned).flatMap((block) =>
    splitOversizedBlock(block, limit),
  );
  const chunks: FormattedMessage[] = [];
  let html = "";
  let plain = "";
  let htmlLen = 0;

  function flush() {
    const trimmedHtml = html.trim();
    const trimmedPlain = plain.trim();
    if (trimmedHtml !== "" && trimmedPlain !== "") {
      chunks.push({ html: trimmedHtml, plain: trimmedPlain });
    }
    html = "";
    plain = "";
    htmlLen = 0;
  }

  for (const piece of pieces) {
    const pieceLen = renderedTelegramLength(piece.html);
    if (html === "" && piece.html === "") continue;
    const sep = html === "" ? 0 : 1;
    if (
      html !== "" &&
      (htmlLen + sep + pieceLen > limit ||
        plain.length + sep + piece.plain.length > limit)
    ) {
      flush();
      if (piece.html === "") continue;
    }
    if (html === "") {
      html = piece.html;
      plain = piece.plain;
      htmlLen = pieceLen;
    } else {
      html += `\n${piece.html}`;
      plain += `\n${piece.plain}`;
      htmlLen += 1 + pieceLen;
    }
  }
  flush();
  return chunks;
}
