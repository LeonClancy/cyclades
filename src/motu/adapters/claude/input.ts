import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";


export function inputStream(first?: string) {
  const messages = first === undefined ? [] : [first];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    send(text: string) {
      messages.push(text);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
      while (!closed) {
        if (!messages.length) await new Promise<void>((resume) => { wake = resume; });
        if (closed) break;
        const text = messages.shift()!;
        yield {
          type: "user", message: { role: "user", content: text }, parent_tool_use_id: null,
          client_composed: true, priority: "now",
        };
      }
    },
  };
}
