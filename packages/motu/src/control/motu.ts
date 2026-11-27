import {
  type ApprovalId,
  ApprovalIdSchema,
  DefaultLimits,
  type ExecCommand,
  type ExecutionEvent,
  type Machine,
  type WorkId,
  type WorkProfile,
} from "@cyclades/contract";
import {
  allowedEnvironment,
  deniedReadPaths,
  enabledTools,
  isTrustedRepo,
  toolsMatch,
  trackedEnvFiles,
} from "../logic/isolation";
import { nextReport, pendingReplay, type Report } from "../logic/outbox";
import { auditValue, cleanText } from "../logic/redaction";
import { validWorkBranch } from "../logic/shell";
import { decideTool, type ToolCall, toolSummary } from "../logic/tools";
import type {
  Audit,
  MotuPorts,
  MotuSettings,
  Repo,
  Session,
  TurnResult,
  Worktree,
} from "./ports";

type Stage =
  | "preparing"
  | "running"
  | "decision"
  | "approval"
  | "completed"
  | "terminal";
type Pending = { id: ApprovalId; type: "tool" | "web" };
type Work = {
  id: WorkId;
  repo: Repo;
  stage: Stage;
  started: boolean;
  web: boolean;
  limits: WorkProfile["limits"];
  worktree: Worktree | undefined;
  session: Session | undefined;
  approval: Pending | undefined;
  pendingText: string[];
  abort: AbortController;
  task: Promise<void>;
};

function isActive(work: Work) {
  return work.stage !== "terminal" && !work.abort.signal.aborted;
}

const capability = {
  auditAllToolCalls: true,
  pausableApproval: true,
  steer: true,
  resume: true,
  fork: false,
  structuredOutput: true,
  contextInjection: true,
  usage: "full",
  isolation: "builtin-sandbox",
} as const;

export function createMotu(settings: MotuSettings, ports: MotuPorts) {
  const works = new Map<WorkId, Work>();
  const cursors = new Map<WorkId, number>();
  const outbox: Report[] = [];
  const environment = allowedEnvironment(
    settings.environment,
    settings.extraEnv,
  );
  const secrets = settings.extraEnv.flatMap((key) => {
    const value = environment[key];
    return value === undefined ? [] : [value];
  });
  let wake: (() => void) | undefined;

  function emit(event: ExecutionEvent, confirmed = 0) {
    const report = nextReport(event, cursors.get(event.workId) ?? 0, confirmed);
    cursors.set(event.workId, report.motuSeq);
    outbox.push(report);
    wake?.();
  }

  function audit(workId: WorkId, entry: Omit<Audit, "time">) {
    return ports.audit(workId, { ...entry, time: new Date().toISOString() });
  }

  function fail(id: WorkId, confirmed: number) {
    emit({ type: "failed", workId: id, reason: "executionError" }, confirmed);
  }

  function launch(work: Work, action: () => Promise<void>) {
    work.task = action().catch(async () => {
      if (!isActive(work)) return;
      console.error("motu: work failed");
      work.stage = "terminal";
      work.session?.[Symbol.dispose]();
      emit({ type: "failed", workId: work.id, reason: "executionError" });
      await audit(work.id, { kind: "finished" }).catch(() =>
        console.error("motu: audit write failed"),
      );
    });
  }

  async function run(
    work: Work,
    text: string | undefined,
    answer?: "allow" | "deny",
  ) {
    const { worktree, session, id, limits } = work;
    if (!isActive(work)) return;
    if (worktree === undefined || session === undefined)
      throw new Error("Motu work is not initialized.");
    if (limits.maxBudgetUsd <= 0 || limits.maxTurns <= 0) {
      await finish(work, {
        type: "failed",
        workId: id,
        reason: "limitExceeded",
      });
      return;
    }
    work.stage = "running";
    const tools = enabledTools(work.web, work.repo.disabledTools);
    const running = session.run({
      text,
      tools,
      limits,
      ...(answer === undefined ? {} : { answer }),
      signal: work.abort.signal,
      async onTools(actual) {
        await audit(id, {
          kind: "tools",
          tools: actual.map((tool) =>
            cleanText(tool, secrets, { maxBytes: 200, singleLine: true }),
          ),
        });
        if (!isActive(work) || !toolsMatch(tools, actual, true)) return false;
        if (!work.started) {
          work.started = true;
          emit({ type: "started", workId: id });
        }
        return true;
      },
      async onTool(call, replay, denyReason) {
        const decision =
          denyReason === undefined
            ? decideTool(call, tools, worktree.path)
            : ({ kind: "deny", reason: denyReason } as const);
        const outcome =
          decision.kind === "approval" && replay !== undefined
            ? ({
                kind: replay,
                reason:
                  replay === "allow"
                    ? "Approved by the operator."
                    : "Denied by the operator.",
              } as const)
            : decision;
        await audit(id, {
          kind: "tool",
          tool: cleanText(call.tool, secrets, {
            maxBytes: 200,
            singleLine: true,
          }),
          input: auditValue(call.input, secrets),
          decision: outcome.kind,
          reason: outcome.reason,
        });
        if (
          isActive(work) &&
          work.started &&
          call.tool !== "StructuredOutput"
        ) {
          emit({
            type: "toolCall",
            workId: id,
            tool: tools.includes(call.tool) ? call.tool : "unknown",
            summary: toolSummary(call, tools, secrets),
          });
        }
        return !isActive(work)
          ? { kind: "deny", reason: "Work stopped." }
          : outcome;
      },
      onUsage(usage, turns) {
        limits.maxTurns -= turns;
        limits.maxBudgetUsd -= usage.costUsd ?? 0;
        if (isActive(work)) emit({ type: "usage", workId: id, ...usage });
      },
    });
    for (const pending of work.pendingText.splice(0)) session.steer(pending);
    const result = await running;
    if (isActive(work)) await handleTurn(work, result);
  }

  async function finish(work: Work, event: ExecutionEvent) {
    await audit(work.id, { kind: "finished" });
    if (!isActive(work)) return;
    if (event.type === "completed") {
      const text = work.pendingText.shift();
      if (text !== undefined) {
        await run(work, text);
        return;
      }
    }
    work.stage = event.type === "completed" ? "completed" : "terminal";
    if (work.stage === "terminal") work.session?.[Symbol.dispose]();
    emit(event);
  }

  function askApproval(
    work: Work,
    type: Pending["type"],
    call?: ToolCall,
    reason?: string,
  ) {
    const approvalId = ApprovalIdSchema.parse(crypto.randomUUID());
    const action =
      type === "web"
        ? ({ kind: "webAccess" } as const)
        : ({
            kind: "shell",
            command: cleanText(call?.command ?? "", secrets),
          } as const);
    work.stage = "approval";
    work.approval = { id: approvalId, type };
    emit({
      type: "needsApproval",
      workId: work.id,
      approvalId,
      action,
      pausable: true,
      category: type === "web" ? "capability" : "irreversible",
      reason: cleanText(
        reason ?? call?.description ?? "External or irreversible shell action.",
        secrets,
      ),
    });
  }

  async function handleTurn(work: Work, result: TurnResult) {
    const workId = work.id;
    switch (result.type) {
      case "completed": {
        const worktree = work.worktree;
        if (worktree === undefined || !validWorkBranch(worktree.branch))
          throw new Error("Invalid work branch.");
        const output = await ports.publish(
          work.repo,
          worktree,
          work.abort.signal,
        );
        if (!isActive(work)) return;
        await finish(work, {
          type: "completed",
          workId,
          summary: cleanText(result.summary, secrets),
          output,
        });
        return;
      }
      case "decision": {
        work.stage = "decision";
        const question = cleanText(result.question, secrets);
        const options = result.options
          ?.slice(0, 20)
          .map((option) => cleanText(option, secrets, { maxBytes: 256 }))
          .filter((option) => option.trim());
        emit({
          type: "needsDecision",
          workId,
          question: question.trim() ? question : "Please respond.",
          options:
            options !== undefined && options.length >= 2 ? options : undefined,
          hint:
            result.hint === undefined
              ? undefined
              : cleanText(result.hint, secrets),
        });
        return;
      }
      case "web":
        if (
          work.web ||
          !settings.allowWeb ||
          !work.repo.allowWeb ||
          !enabledTools(true, work.repo.disabledTools).some(
            (tool) => tool === "WebFetch" || tool === "WebSearch",
          )
        ) {
          await finish(work, {
            type: "failed",
            workId,
            reason: "executionError",
          });
          return;
        }
        askApproval(work, "web", undefined, result.reason);
        return;
      case "deferred":
        askApproval(work, "tool", result.call);
        return;
      case "failed":
        await finish(work, { ...result, workId });
        return;
      default: {
        const unreachable: never = result;
        return unreachable;
      }
    }
  }

  function handle(command: ExecCommand) {
    const { workId, motuSeq } = command.params;
    cursors.set(workId, Math.max(cursors.get(workId) ?? 0, motuSeq));
    const work = works.get(workId);
    if (command.method === "exec.start") {
      const { repo, prompt, agent, profile, limits } = command.params;
      const selected = Object.hasOwn(settings.repos, repo)
        ? settings.repos[repo]
        : undefined;
      if (work !== undefined || selected === undefined || agent !== "claude") {
        fail(workId, motuSeq);
        return;
      }
      const next: Work = {
        id: workId,
        repo: selected,
        stage: "preparing",
        started: false,
        approval: undefined,
        web:
          profile?.tools.web === true && settings.allowWeb && selected.allowWeb,
        limits: {
          maxTurns:
            profile?.limits.maxTurns ??
            limits?.maxTurns ??
            DefaultLimits.maxTurns,
          maxBudgetUsd:
            profile?.limits.maxBudgetUsd ??
            limits?.maxBudgetUsd ??
            DefaultLimits.maxBudgetUsd,
        },
        worktree: undefined,
        session: undefined,
        pendingText: [],
        abort: new AbortController(),
        task: Promise.resolve(),
      };
      works.set(workId, next);
      launch(next, async () => {
        const worktree = await ports.prepare(
          selected,
          workId,
          next.abort.signal,
        );
        if (!isActive(next)) return;
        if (!validWorkBranch(worktree.branch))
          throw new Error("Invalid work branch.");
        next.worktree = worktree;
        next.session = ports.session({
          workId,
          worktree,
          environment,
          machine: settings.name,
          trusted: isTrustedRepo(selected),
          deniedPaths: deniedReadPaths(
            settings.home,
            worktree.path,
            [
              ...settings.deniedPaths,
              ...settings.privatePaths,
              `${settings.dataDir}/audit`,
            ],
            trackedEnvFiles(worktree.tracked),
          ),
          allowedDomains: settings.allowedDomains,
        });
        await run(next, prompt);
      });
      return;
    }
    if (work === undefined || work.stage === "terminal") {
      fail(workId, motuSeq);
      return;
    }

    switch (command.method) {
      case "exec.send":
        if (work.stage === "preparing" || work.stage === "running") {
          if (!work.session?.steer(command.params.text))
            work.pendingText.push(command.params.text);
          return;
        }
        if (work.stage === "decision" || work.stage === "completed")
          launch(work, () => run(work, command.params.text));
        else fail(workId, motuSeq);
        return;
      case "exec.stop":
        stop(work);
        return;
      case "exec.answerApproval": {
        const { approvalId, answer } = command.params;
        if (work.stage !== "approval" || work.approval?.id !== approvalId) {
          fail(workId, motuSeq);
          return;
        }
        const pending = work.approval;
        work.approval = undefined;
        if (answer === "stop") {
          stop(work);
          return;
        }
        if (pending.type === "web") {
          if (answer === "allow") work.web = true;
          launch(work, () =>
            run(
              work,
              answer === "allow"
                ? "The operator enabled web access. Continue the work."
                : "The operator denied web access. Continue without web access.",
            ),
          );
        } else {
          launch(work, () => run(work, undefined, answer));
        }
        return;
      }
      default: {
        const unreachable: never = command;
        return unreachable;
      }
    }
  }

  function stop(work: Work) {
    work.stage = "terminal";
    emit({ type: "stopped", workId: work.id });
    const previous = work.task;
    work.task = (async () => {
      try {
        await work.session
          ?.interrupt()
          .catch(() => console.warn("motu: session interrupt failed"));
      } finally {
        work.abort.abort();
        work.session?.[Symbol.dispose]();
        await previous;
        await audit(work.id, { kind: "finished" }).catch(() =>
          console.error("motu: audit write failed"),
        );
      }
    })();
  }

  const capabilities: Machine["capabilities"] = {
    claude: {
      ...capability,
      web:
        settings.allowWeb &&
        Object.values(settings.repos).some((repo) => repo.allowWeb),
    },
  };

  return {
    command: handle,
    registration() {
      return {
        name: settings.name,
        repos: Object.keys(settings.repos),
        capabilities,
        activeWorkIds: [...works.values()]
          .filter(({ stage }) => stage !== "terminal" && stage !== "completed")
          .map(({ id }) => id),
        pendingReplay: pendingReplay(outbox),
      };
    },
    peek() {
      return outbox[0];
    },
    acknowledge(report: Report, accepted: boolean) {
      if (outbox[0] !== report) return;
      outbox.shift();
      if (accepted) return;
      for (let index = outbox.length - 1; index >= 0; index--) {
        if (outbox[index]?.event.workId === report.event.workId)
          outbox.splice(index, 1);
      }
    },
    onReport(listener: () => void) {
      wake = listener;
    },
    async [Symbol.asyncDispose]() {
      for (const work of works.values()) {
        work.abort.abort();
        work.session?.[Symbol.dispose]();
      }
      await Promise.all([...works.values()].map((work) => work.task));
    },
  };
}
