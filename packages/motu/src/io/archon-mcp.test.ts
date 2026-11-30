import { expect, test } from "bun:test";
import {
  type ArchonCommand,
  RpcResponseSchema,
  WorkIdSchema,
} from "@cyclades/contract";
import { createArchonMcp } from "./archon-mcp";

test("Archon MCP authenticates each request and forwards only validated tools", async () => {
  const commands: ArchonCommand[] = [];
  const mcp = createArchonMcp(async (command) => {
    commands.push(command);
    return command.type === "events"
      ? { ok: true, value: { type: "events", events: [] } }
      : { ok: true, value: { type: "ok" } };
  });
  const { url, token } = mcp.endpoint;
  const request = (
    method: string,
    params?: object,
    bearer = token,
    id: number | undefined = 1,
    origin?: string,
  ) =>
    fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        ...(origin === undefined ? {} : { Origin: origin }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
    });
  async function result(method: string, params?: object) {
    const response = await request(method, params);
    return RpcResponseSchema.parse(await response.json());
  }
  {
    await using _server = mcp;
    expect(new URL(url).hostname).toBe("127.0.0.1");
    expect((await request("tools/list", {}, "wrong")).status).toBe(401);
    expect(
      (await request("tools/list", {}, token, 1, "https://other.example"))
        .status,
    ).toBe(403);
    expect(
      await result("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fake", version: "1" },
      }),
    ).toMatchObject({
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
    });
    expect(
      (
        await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
        })
      ).status,
    ).toBe(202);
    const listed = await result("tools/list");
    expect(listed).toMatchObject({
      result: {
        tools: [
          { name: "cyclades_list_machines" },
          { name: "cyclades_list_works" },
          { name: "cyclades_show_work" },
          { name: "cyclades_start_work" },
          { name: "cyclades_send_work" },
          { name: "cyclades_stop_work" },
          { name: "cyclades_list_groups" },
          {
            name: "cyclades_add_group",
            inputSchema: {
              properties: { webSearch: { type: "boolean" } },
            },
          },
          { name: "cyclades_remove_group" },
        ],
      },
    });
    expect(
      await result("tools/call", { name: "cyclades_answer_approval" }),
    ).toMatchObject({
      error: { code: -32602 },
    });
    expect(
      await result("tools/call", {
        name: "cyclades_start_work",
        arguments: { repo: "repo", prompt: "Do work", profile: {} },
      }),
    ).toMatchObject({ error: { code: -32602 } });
    for (const name of ["cyclades_add_group", "cyclades_remove_group"]) {
      for (const chatId of ["100123", "-0", "-12.3", -100123]) {
        expect(
          await result("tools/call", {
            name,
            arguments: { bot: "work", chatId },
          }),
        ).toMatchObject({ error: { code: -32602 } });
      }
    }
    expect(commands).toEqual([]);
    expect(
      await result("tools/call", { name: "cyclades_list_machines" }),
    ).toMatchObject({
      result: { isError: false },
    });
    const workId = WorkIdSchema.parse(crypto.randomUUID());
    expect(
      await result("tools/call", {
        name: "cyclades_show_work",
        arguments: { workId },
      }),
    ).toMatchObject({
      result: { isError: false },
    });
    expect(
      await result("tools/call", {
        name: "cyclades_start_work",
        arguments: {
          repo: "repo",
          prompt: "Do work",
          agent: "codex",
          web: true,
        },
      }),
    ).toMatchObject({ result: { isError: false } });
    expect(
      await result("tools/call", {
        name: "cyclades_add_group",
        arguments: { bot: "work", chatId: "-100123", webSearch: true },
      }),
    ).toMatchObject({ result: { isError: false } });
    expect(commands).toMatchObject([
      { type: "machines" },
      { type: "status", workId },
      { type: "events", workId },
      {
        type: "start",
        agent: "codex",
        repo: "repo",
        prompt: "Do work",
        profile: { tools: { web: true } },
      },
      {
        type: "upsertGroup",
        channel: "telegram",
        bot: "work",
        chatId: "-100123",
        trigger: "mention",
        defaultAgent: "claude",
        webSearch: true,
      },
    ]);
  }
  await expect(request("tools/list")).rejects.toThrow();
});
