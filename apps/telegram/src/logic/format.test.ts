import { expect, test } from "bun:test";
import {
  formatTelegramMessages,
  markdownToTelegramHtml,
  renderedTelegramLength,
} from "./format";

test("converts real weather reply with nested lists, bold, and parenthesized link labels", () => {
  const input = [
    "目前台北時間剛過午夜（11/30 00:00），以下一併提供 **11/30（週一）** 與 **12/1（週二）** 台北內湖的天氣預報：",
    "",
    "* **11/30（週一）**",
    "  * **天氣**：晴時多雲，降雨機率低（約 10%）",
    "  * **氣溫**：約 **16°C ~ 26°C**（清晨偏涼）",
    "",
    "**小提醒**：早晚偏涼。",
    "",
    "資料來源：[中央氣象署 (cwa.gov.tw)](https://vertexaisearch.cloud.google.com/redirect/abc=1&b=2)、[Weathernews](https://example.com/a_(b))",
  ].join("\n");

  const html = markdownToTelegramHtml(input);
  expect(html).toContain("<b>11/30（週一）</b> 與 <b>12/1（週二）</b>");
  expect(html).toContain("• <b>11/30（週一）</b>");
  expect(html).toContain("  ◦ <b>天氣</b>：晴時多雲");
  expect(html).toContain("  ◦ <b>氣溫</b>：約 <b>16°C ~ 26°C</b>");
  expect(html).toContain("<b>小提醒</b>：早晚偏涼。");
  expect(html).toContain(
    '<a href="https://vertexaisearch.cloud.google.com/redirect/abc=1&amp;b=2">中央氣象署 (cwa.gov.tw)</a>',
  );
  expect(html).toContain('<a href="https://example.com/a_(b)">Weathernews</a>');
  expect(html).not.toContain("**");
});

test("preserves code blocks, inline code, snake_case identifiers, and escapes unsafe HTML/URLs", () => {
  const input = [
    "# 標題",
    "",
    "使用 `cyclades_list_machines` 與 `a < b && c > d`，不要破壞 snake_case_name 或 2 * 3 * 4。",
    "",
    "```ts",
    "const x = a < b && c > d;",
    "const y = '**not bold**';",
    "```",
    "",
    "> 引用 *斜體* 與 ~~刪除線~~ 與 <script>alert(1)</script>",
    "",
    "[危險連結](javascript:alert(1))",
  ].join("\n");

  const html = markdownToTelegramHtml(input);
  expect(html).toContain("<b>標題</b>");
  expect(html).toContain("<code>cyclades_list_machines</code>");
  expect(html).toContain("<code>a &lt; b &amp;&amp; c &gt; d</code>");
  expect(html).toContain("snake_case_name");
  expect(html).toContain("2 * 3 * 4");
  expect(html).toContain(
    "<pre><code class=\"language-ts\">const x = a &lt; b &amp;&amp; c &gt; d;\nconst y = '**not bold**';</code></pre>",
  );
  expect(html).toContain(
    "<blockquote>引用 <i>斜體</i> 與 <s>刪除線</s> 與 &lt;script&gt;alert(1)&lt;/script&gt;</blockquote>",
  );
  expect(html).not.toContain("<a ");
  expect(html).toContain("[危險連結]");
});

test("formats Markdown tables into aligned pre blocks", () => {
  const input = [
    "| Agent | Fast |",
    "| --- | --- |",
    "| claude | yes |",
    "| gemini | no |",
  ].join("\n");

  const html = markdownToTelegramHtml(input);
  expect(html.startsWith("<pre>")).toBe(true);
  expect(html.endsWith("</pre>")).toBe(true);
  expect(html).toContain("claude | yes");
  expect(html).toContain("-------+-----");
});

test("chunks long replies and long code blocks without exceeding the Telegram limit or breaking tags", () => {
  const longText = "x".repeat(4200);
  const chunks = formatTelegramMessages(longText, 4096);
  expect(chunks.length).toBe(2);
  expect(chunks.map((c) => c.plain).join("")).toBe(longText);
  for (const chunk of chunks) {
    expect(renderedTelegramLength(chunk.html)).toBeLessThanOrEqual(4096);
    expect(chunk.plain.length).toBeLessThanOrEqual(4096);
  }

  const bigCode = [
    "```ts",
    ...Array.from(
      { length: 120 },
      (_, i) => `const line_${i} = "${"a".repeat(40)}";`,
    ),
    "```",
  ].join("\n");
  const codeChunks = formatTelegramMessages(bigCode, 1000);
  expect(codeChunks.length).toBeGreaterThan(1);
  for (const chunk of codeChunks) {
    expect(chunk.html.startsWith('<pre><code class="language-ts">')).toBe(true);
    expect(chunk.html.endsWith("</code></pre>")).toBe(true);
    expect(renderedTelegramLength(chunk.html)).toBeLessThanOrEqual(1000);
  }
});

test("strips ANSI escape sequences and does not split surrogate pairs", () => {
  const input = `\u001b[31m**紅字**\u001b[0m ${"🧪".repeat(2100)}`;
  const chunks = formatTelegramMessages(input, 4096);
  expect(chunks.length).toBe(2);
  expect(chunks[0]?.html).toContain("<b>紅字</b>");
  expect(chunks[0]?.html).not.toContain("\u001b");
  for (const chunk of chunks) {
    expect(chunk.html.isWellFormed()).toBe(true);
    expect(chunk.plain.isWellFormed()).toBe(true);
  }
});

test("handles headings with bold spans, task lists, images, autolinks, rules, escapes, and long quotes", () => {
  const input = [
    "## **第一段** 與 **第二段**",
    "",
    "---",
    "",
    "- [x] 已完成",
    " - [ ] 待辦（1-space indent）",
    "1. 第一步",
    "  2. 子步驟",
    "",
    "圖表：![天氣圖](https://example.com/weather.png) 與 <https://example.com/docs>",
    "跳脫：\\*不是斜體\\* 與 ***粗斜體***",
  ].join("\n");

  const html = markdownToTelegramHtml(input);
  expect(html).toContain("<b>第一段 與 第二段</b>");
  expect(html).toContain("────────");
  expect(html).toContain("☑ 已完成");
  expect(html).toContain("  ☐ 待辦（1-space indent）");
  expect(html).toContain("1. 第一步");
  expect(html).toContain("  2. 子步驟");
  expect(html).toContain(
    '<a href="https://example.com/weather.png">天氣圖</a>',
  );
  expect(html).not.toContain("!<a ");
  expect(html).toContain(
    '<a href="https://example.com/docs">https://example.com/docs</a>',
  );
  expect(html).toContain("*不是斜體*");
  expect(html).toContain("<b><i>粗斜體</i></b>");

  const longQuote = Array.from(
    { length: 40 },
    (_, i) => `> 第 ${i} 行引用內容 ${"字".repeat(30)}`,
  ).join("\n");
  const quoteChunks = formatTelegramMessages(longQuote, 400);
  expect(quoteChunks.length).toBeGreaterThan(1);
  for (const chunk of quoteChunks) {
    expect(chunk.html.startsWith("<blockquote>")).toBe(true);
    expect(chunk.html.endsWith("</blockquote>")).toBe(true);
    expect(renderedTelegramLength(chunk.html)).toBeLessThanOrEqual(400);
  }
});
