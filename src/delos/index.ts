import { Database } from "bun:sqlite";
import type { ApprovalAnswer, Command, IsolationConfig, WorkEvent, WorkState } from "../contract";
import type { MotuLink } from "../motu/link";

const retentionMs = 30 * 24 * 60 * 60 * 1000;

interface Work {
  workId: string;
  machine: string;
  agent: "claude";
  repo: string;
  origin: string | null;
  state: WorkState;
  lastSeq: number;
  summary: string | null;
  retainUntil: string | null;
}

interface WorkSettings {
  machine: string;
  repos: ReadonlyMap<string, string>;
  maxTurns: number;
  maxBudgetUsd: number;
  isolation: IsolationConfig;
}

export type RecordedEvent = { seq: number; event: WorkEvent };

export class Delos {
  private readonly db: Database;
  private readonly live = new Set<string>();
  private readonly decisions = new Map<string, number>();
  private readonly approvals = new Map<string, Map<string, boolean>>();

  constructor(filename: string, private readonly motu: MotuLink, private readonly settings: WorkSettings) {
    this.db = new Database(filename, { create: true, strict: true });
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS works (
        workId TEXT PRIMARY KEY, machine TEXT NOT NULL, agent TEXT NOT NULL, repo TEXT NOT NULL,
        state TEXT NOT NULL, lastSeq INTEGER NOT NULL DEFAULT 0, summary TEXT, retainUntil TEXT, origin TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        workId TEXT NOT NULL REFERENCES works(workId), seq INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (workId, seq)
      );
      CREATE TABLE IF NOT EXISTS herald_events (type TEXT NOT NULL, at TEXT NOT NULL);
    `);
    this.db.transaction(() => {
      const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(works)").all();
      if (!columns.some(({ name }) => name === "origin")) this.db.exec("ALTER TABLE works ADD COLUMN origin TEXT");
    }).immediate();
    motu.onEvent((event, state) => this.record(event, state));
  }

  close(): void {
    this.db.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  listWorks(): Work[] {
    return this.db.query<Work, []>("SELECT * FROM works ORDER BY rowid DESC").all();
  }

  getWork(workId: string) {
    const work = this.work(workId);
    const rows = this.db.query<{ seq: number; body: string }, [string]>(
      "SELECT seq, body FROM events WHERE workId = ? ORDER BY seq DESC LIMIT 10",
    ).all(workId);
    return { ...work, events: rows.reverse().map(({ seq, body }) => ({ seq, event: JSON.parse(body) as WorkEvent })) };
  }

  eventsAfter(workId: string, seq: number): RecordedEvent[] {
    return this.db.query<{ seq: number; body: string }, [string, number]>(
      "SELECT seq, body FROM events WHERE workId = ? AND seq > ? ORDER BY seq LIMIT 100",
    ).all(workId, seq).map((row) => ({ seq: row.seq, event: JSON.parse(row.body) as WorkEvent }));
  }

  recordHerald(type: "conversationMessage" | "incognitoOn" | "incognitoOff"): void {
    this.db.run("INSERT INTO herald_events (type, at) VALUES (?, ?)", [type, new Date().toISOString()]);
  }

  pruneExpired(now = new Date()): number {
    return this.db.run(
      "DELETE FROM events WHERE workId IN (SELECT workId FROM works WHERE retainUntil <= ?)",
      [now.toISOString()],
    ).changes;
  }

  async startWork(repo: string, prompt: string, origin: string | null = null): Promise<Work> {
    const cwd = this.settings.repos.get(repo);
    if (!cwd || !prompt.trim()) throw new Error("請提供設定檔內的 repo 名稱與工作說明");
    const { machine, maxBudgetUsd, maxTurns, isolation } = this.settings;
    const workId = crypto.randomUUID();
    this.db.run("INSERT INTO works (workId, machine, agent, repo, state, origin) VALUES (?, ?, 'claude', ?, 'running', ?)",
      [workId, machine, repo, origin]);
    this.live.add(workId);
    try {
      await this.motu.command({ type: "start", workId, agent: "claude", cwd, prompt, machineContext: `機器名稱 ${machine}`, isolation, maxBudgetUsd, maxTurns });
    } catch {
      this.record({ type: "failed", workId, at: new Date().toISOString(), reason: "execution", detail: "motu 無法啟動工作" }, "failed");
    }
    return this.work(workId);
  }

  async sendToRunningWork(workId: string, text: string): Promise<void> {
    const work = this.work(workId);
    if (!this.live.has(workId) || work.state !== "running" || !text.trim()) throw new Error("只能對正在執行的工作傳話");
    await this.motu.command({ type: "send", workId, text });
  }

  decisionPending(workId: string, seq: number): boolean {
    return this.decisions.get(workId) === seq;
  }

  approvalPending(workId: string, approvalId: string): boolean {
    return this.approvals.get(workId)?.get(approvalId) === true;
  }

  async replyToDecision(request: { workId: string; seq: number; text: string }): Promise<boolean> {
    const { workId, seq, text } = request;
    if (!text.trim() || !this.decisionPending(workId, seq)) return false;
    this.decisions.delete(workId);
    await this.dispatch({ type: "send", workId, text });
    return true;
  }

  async answerApprovalButton(workId: string, approvalId: string, answer: ApprovalAnswer): Promise<boolean> {
    if (answer !== "allow" && answer !== "deny" && answer !== "stop") return false;
    const approvals = this.approvals.get(workId);
    if (!approvals?.get(approvalId)) return false;
    approvals.set(approvalId, false);
    await this.dispatch({ type: "answerApproval", workId, approvalId, answer });
    return true;
  }

  private work(workId: string): Work {
    const work = this.db.query<Work, [string]>("SELECT * FROM works WHERE workId = ?").get(workId);
    if (!work) throw new Error("找不到工作");
    return work;
  }

  private async dispatch(command: Extract<Command, { type: "send" | "answerApproval" }>): Promise<void> {
    const previous = this.work(command.workId);
    const state = await this.motu.command(command);
    // A synchronous or concurrent adapter event takes precedence over the command receipt.
    this.db.run("UPDATE works SET state = ? WHERE workId = ? AND lastSeq = ?", [state, command.workId, previous.lastSeq]);
  }

  private record(event: WorkEvent, state: WorkState): void {
    const { workId } = event;
    const seq = this.db.transaction(() => {
      const seq = this.work(workId).lastSeq + 1;
      this.db.run("INSERT INTO events (workId, seq, body) VALUES (?, ?, ?)", [workId, seq, JSON.stringify(event)]);
      this.db.run("UPDATE works SET state = ?, lastSeq = ? WHERE workId = ?", [state, seq, workId]);
      if (event.type === "completed" || event.type === "failed" || event.type === "stopped") {
        const summary = event.type === "completed" ? event.summary : event.type === "failed" ? event.detail : "工作已停止";
        this.db.run("UPDATE works SET summary = ?, retainUntil = ? WHERE workId = ?",
          [summary, new Date(Date.parse(event.at) + retentionMs).toISOString(), workId]);
      }
      return seq;
    })();
    if (event.type === "needsDecision") this.decisions.set(workId, seq);
    if (event.type === "needsApproval" || event.type === "approvalExpired") {
      const approvals = this.approvals.get(workId) ?? new Map<string, boolean>();
      if (!approvals.has(event.approvalId)) approvals.set(event.approvalId, true);
      this.approvals.set(workId, approvals);
    }
    if (state === "completed" || state === "failed" || state === "stopped") {
      this.live.delete(workId);
      this.decisions.delete(workId);
      this.approvals.delete(workId);
    }
  }
}
