import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { Command, Start, WorkEvent, WorkState } from "../contract";
import { ClaudeAdapter } from "./adapters/claude";
import { git, pushWorkBranch, workBranch, workBranchCommit } from "./git";
import type { MotuLink } from "./link";

interface Checkout {
  cwd: string;
  branch: string;
  base?: string;
  finishing?: Promise<void>;
}

export class LocalMotu implements MotuLink {
  private readonly adapter: ClaudeAdapter;
  private readonly checkouts = new Map<string, Checkout>();
  private publish?: (event: WorkEvent, state: WorkState) => void;

  constructor(
    private readonly remotes: ReadonlyMap<string, string>,
    sdk?: ConstructorParameters<typeof ClaudeAdapter>[1],
    private readonly env = process.env,
  ) {
    this.adapter = new ClaudeAdapter((event) => this.receive(event), sdk, true, env);
  }

  onEvent(listener: (event: WorkEvent, state: WorkState) => void): void {
    this.publish = listener;
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.checkouts].map(([id, checkout]) => checkout.finishing ?? this.adapter.stop(id)));
  }

  async command(command: Command): Promise<WorkState> {
    const { workId } = command;
    switch (command.type) {
      case "start":
        await this.start(command);
        break;
      case "send":
        if (!["running", "awaitingDecision"].includes(this.adapter.status(workId))) throw new Error("工作目前無法收訊息");
        this.adapter.send(workId, command.text);
        break;
      case "answerApproval":
        await this.adapter.answerApproval(workId, command.approvalId, command.answer);
        break;
      case "stop":
        await this.adapter.stop(workId);
        break;
      case "status":
        break;
    }
    return this.adapter.status(workId);
  }

  private async start(request: Start): Promise<void> {
    const { workId, cwd } = request;
    if ([...this.checkouts.values()].some((checkout) => checkout.cwd === cwd)) throw new Error("這個 checkout 已有工作");
    const checkout: Checkout = { cwd, branch: workBranch(workId) };
    this.checkouts.set(workId, checkout);
    try {
      if (!(await lstat(join(cwd, ".git"))).isDirectory() || await git(cwd, ["rev-parse", "--show-toplevel"], this.env) !== cwd) {
        throw new Error("需要獨立的 Git repo 根目錄");
      }
      if (await git(cwd, ["-c", "core.fsmonitor=false", "status", "--porcelain"], this.env)) throw new Error("checkout 有未提交的變更");
      checkout.base = await git(cwd, ["rev-parse", "HEAD"], this.env);
      await git(cwd, ["-c", "core.hooksPath=/dev/null", "switch", "-c", checkout.branch], this.env);
      this.adapter.start({
        ...request,
        machineContext: `${request.machineContext}。工作 branch 為 ${checkout.branch}。若要交付程式碼變更，請在這個 branch 建立本機 commit。push 由 motu 處理。`,
      });
    } catch (error) {
      this.checkouts.delete(workId);
      throw error;
    }
  }

  private receive(event: WorkEvent): void {
    if (event.type === "completed") {
      const checkout = this.checkouts.get(event.workId)!;
      checkout.finishing = this.complete(event, checkout);
      return;
    }
    if (event.type === "failed" || event.type === "stopped") this.checkouts.delete(event.workId);
    this.publish?.(event, this.adapter.status(event.workId));
  }

  private async complete(event: Extract<WorkEvent, { type: "completed" }>, checkout: Checkout): Promise<void> {
    const { workId } = event;
    let result: WorkEvent;
    try {
      const commit = await workBranchCommit(checkout.cwd, workId);
      const remote = this.remotes.get(checkout.cwd);
      const changed = commit !== checkout.base;
      if (remote && changed) await pushWorkBranch(checkout.cwd, workId, remote, this.env);
      result = { ...event, at: new Date().toISOString(), artifacts: { branch: checkout.branch, commit: changed ? commit : undefined } };
    } catch {
      result = { type: "failed", workId, at: new Date().toISOString(), reason: "execution", detail: `motu 無法完成 Git 交付。請檢查本機 branch ${checkout.branch}。` };
    }
    this.checkouts.delete(workId);
    this.publish?.(result, result.type);
  }
}
