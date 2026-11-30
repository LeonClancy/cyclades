import {
  AgentSchema,
  type ApprovalId,
  ApprovalIdSchema,
  DefaultLimits,
  type ExecCommand,
  type ExecDeployCommand,
  type ExecMergeParams,
  type ExecutionEvent,
  type Machine,
  type MergeResult,
  type MotuDeployReportParams,
  type WorkId,
  type WorkProfile,
} from "@cyclades/contract";
import {
  allowedEnvironment,
  deniedReadPaths,
  enabledTools,
  isTrustedRepo,
  pathsOverlap,
  toolsMatch,
  trackedEnvFiles,
} from "../logic/isolation";
import { nextReport, pendingReplay, type Report } from "../logic/outbox";
import { auditValue, cleanText } from "../logic/redaction";
import { validWorkBranch } from "../logic/shell";
import { decideTool, toolSummary } from "../logic/tools";
import { createMotuChats } from "./chat";
import type {
  Audit,
  MotuPorts,
  MotuSettings,
  Repo,
  Session,
  Turn,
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
type PendingApproval =
  | { type: "tool" | "web" }
  | { type: "live"; reply: PromiseWithResolvers<"allow" | "deny"> };
type ApprovalAction = Parameters<Turn["onApproval"]>[0];
type FinalEvent = Extract<ExecutionEvent, { type: "completed" | "failed" }>;
type Work = {
  id: WorkId;
  repo: Repo;
  stage: Stage;
  started: boolean;
  web: boolean;
  limits: WorkProfile["limits"];
  worktree: Worktree | undefined;
  session: Session | undefined;
  options: Pick<WorkProfile, "model" | "effort">;
  pausableApproval: boolean;
  supportsWeb: boolean;
  approval: (PendingApproval & { id: ApprovalId }) | undefined;
  pendingText: string[];
  abort: AbortController;
  task: Promise<void>;
};

function isActive(work: Work) {
  return work.stage !== "terminal" && !work.abort.signal.aborted;
}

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
  const chats = createMotuChats(settings, ports.chat, secrets);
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

  function auditGitFailure(
    { id, repo }: Pick<Work, "id" | "repo">,
    tool: string,
  ) {
    const remote = repo.remote;
    const privateValues =
      remote === undefined
        ? secrets
        : [...secrets, remote.sshKeyFile, remote.knownHostsFile];
    return (reason: string) =>
      audit(id, {
        kind: "git",
        tool,
        reason: cleanText(reason, privateValues),
      }).catch(() => console.error("motu: audit write failed"));
  }

  function fail(id: WorkId, confirmed: number) {
    emit({ type: "failed", workId: id, reason: "executionError" }, confirmed);
  }

  async function close(work: Work, interrupt = false) {
    work.stage = "terminal";
    work.abort.abort();
    const pending = work.approval;
    work.approval = undefined;
    if (pending?.type === "live")
      pending.reply.reject(work.abort.signal.reason);
    const session = work.session;
    work.session = undefined;
    if (session === undefined) return;
    try {
      if (interrupt) {
        await session
          .interrupt()
          .catch(() => console.warn("motu: session interrupt failed"));
      }
    } finally {
      try {
        const dispose = session[Symbol.asyncDispose];
        if (dispose === undefined) session[Symbol.dispose]();
        else await dispose.call(session);
      } catch {
        console.warn("motu: session disposal failed");
      }
    }
  }

  function launch(work: Work, action: () => Promise<void>) {
    work.task = action().catch(async () => {
      if (!isActive(work)) return;
      console.error("motu: work failed");
      await finish(work, {
        type: "failed",
        workId: work.id,
        reason: "executionError",
      });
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
    function markStarted() {
      if (!isActive(work) || work.started) return;
      work.started = true;
      emit({ type: "started", workId: id });
    }
    const running = session.run({
      text,
      ...work.options,
      tools,
      limits,
      ...(answer === undefined ? {} : { answer }),
      signal: work.abort.signal,
      onStarted: markStarted,
      async onTools(actual) {
        await audit(id, {
          kind: "tools",
          tools: actual.map((tool) =>
            cleanText(tool, secrets, { maxBytes: 200, singleLine: true }),
          ),
        });
        if (!isActive(work) || !toolsMatch(tools, actual, true)) return false;
        markStarted();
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
          work.stage === "running" &&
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
      onApproval(action, reason) {
        if (
          !isActive(work) ||
          work.stage !== "running" ||
          work.pausableApproval
        )
          return Promise.reject(new Error("Live approval is unavailable."));
        const reply = Promise.withResolvers<"allow" | "deny">();
        askApproval(work, { type: "live", reply }, action, reason);
        return reply.promise;
      },
      onUsage(usage, turns) {
        limits.maxTurns -= turns;
        limits.maxBudgetUsd -= usage.costUsd ?? 0;
        if (isActive(work)) emit({ type: "usage", workId: id, ...usage });
      },
    });
    for (const pending of work.pendingText.splice(0)) session.steer(pending);
    const interrupted = { type: "failed", reason: "interrupted" } as const;
    let result: TurnResult;
    try {
      const exited = session.exited;
      result = await (exited === undefined
        ? running
        : Promise.race([
            running,
            exited.then(() => {
              // Prevent an unhandled rejection if close() later rejects pending live approval.
              void running.catch(() => {});
              return interrupted;
            }),
          ]));
    } catch (error) {
      if (work.approval?.type !== "live") throw error;
      result = interrupted;
    }
    if (isActive(work))
      await handleTurn(
        work,
        work.approval?.type === "live" ? interrupted : result,
      );
  }

  async function finish(work: Work, event: FinalEvent) {
    if (event.type === "failed") {
      if (!isActive(work)) return;
      await close(work);
      emit(event);
      await audit(work.id, { kind: "finished" }).catch(() =>
        console.error("motu: audit write failed"),
      );
      return;
    }
    await audit(work.id, { kind: "finished" });
    if (!isActive(work)) return;
    const text = work.pendingText.shift();
    if (text !== undefined) {
      await run(work, text);
      return;
    }
    work.stage = "completed";
    emit(event);
  }

  function askApproval(
    work: Work,
    pending: PendingApproval,
    action: ApprovalAction,
    reason: string,
  ) {
    const approvalId = ApprovalIdSchema.parse(crypto.randomUUID());
    const { kind, command, path, domain, branch } = action;
    const clean = (value: string | undefined) =>
      value === undefined ? undefined : cleanText(value, secrets);
    work.stage = "approval";
    work.approval = { ...pending, id: approvalId };
    emit({
      type: "needsApproval",
      workId: work.id,
      approvalId,
      action: {
        kind,
        command: clean(command),
        path: clean(path),
        domain: clean(domain),
        branch: clean(branch),
      },
      pausable: pending.type !== "live",
      category: kind === "webAccess" ? "capability" : "irreversible",
      reason: cleanText(reason, secrets),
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
          auditGitFailure(work, "git push"),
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
          !work.supportsWeb ||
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
        askApproval(
          work,
          { type: "web" },
          { kind: "webAccess" },
          result.reason,
        );
        return;
      case "deferred":
        if (!work.pausableApproval) {
          await finish(work, {
            type: "failed",
            workId,
            reason: "executionError",
          });
          return;
        }
        askApproval(
          work,
          { type: "tool" },
          { kind: "shell", command: result.call.command ?? "" },
          result.call.description ?? "External or irreversible shell action.",
        );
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
      const adapter = ports.adapters[agent];
      if (
        work !== undefined ||
        selected === undefined ||
        adapter === undefined
      ) {
        fail(workId, motuSeq);
        return;
      }
      const agentConfig = settings.agents?.[agent];
      const options = {
        model: command.params.model ?? profile?.model ?? agentConfig?.model,
        effort: command.params.effort ?? profile?.effort ?? agentConfig?.effort,
      };
      const next: Work = {
        id: workId,
        repo: selected,
        stage: "preparing",
        started: false,
        approval: undefined,
        pausableApproval: adapter.capabilities.pausableApproval,
        supportsWeb: adapter.capabilities.web !== false,
        options,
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
        if (selected.remote !== undefined) {
          const refreshed = await ports.refreshBase(
            selected,
            next.abort.signal,
            auditGitFailure(next, "git fetch"),
          );
          if (!isActive(next)) return;
          if (!refreshed.ok) {
            await finish(next, {
              type: "failed",
              workId,
              reason: "executionError",
            });
            return;
          }
        }
        const worktree = await ports.prepare(
          selected,
          workId,
          next.abort.signal,
        );
        if (!isActive(next)) return;
        if (!validWorkBranch(worktree.branch))
          throw new Error("Invalid work branch.");
        if (
          settings.readablePaths.some((path) =>
            [worktree.path, ...worktree.gitWritable].some((writable) =>
              pathsOverlap(path, writable),
            ),
          )
        )
          throw new Error(
            "Motu readablePaths overlap with the worktree or writable Git paths.",
          );
        next.worktree = worktree;
        next.session = adapter.create({
          ...options,
          binaryPath: agentConfig?.binaryPath,
          configDir: agentConfig?.configDir,
          workId,
          worktree,
          environment,
          machine: settings.name,
          trusted: isTrustedRepo(selected),
          readablePaths: settings.readablePaths,
          deniedPaths: deniedReadPaths(
            settings.home,
            worktree.path,
            [
              ...settings.deniedPaths,
              ...settings.privatePaths,
              ...(agentConfig?.configDir === undefined
                ? []
                : [agentConfig.configDir]),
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
        if (work.stage === "completed" && work.repo.remote !== undefined) {
          work.stage = "preparing";
          launch(work, async () => {
            const onFailure = auditGitFailure(work, "git fetch");
            try {
              await ports.refreshBase(work.repo, work.abort.signal, onFailure);
            } catch {
              if (!isActive(work)) return;
              await onFailure("Git base could not be refreshed.");
            }
            await run(work, command.params.text);
          });
        } else if (work.stage === "decision" || work.stage === "completed")
          launch(work, () => run(work, command.params.text));
        else fail(workId, motuSeq);
        return;
      case "exec.stop":
        stop(work);
        return;
      case "exec.answerApproval": {
        const { approvalId, answer } = command.params;
        const pending = work.approval;
        if (work.stage !== "approval" || pending?.id !== approvalId) return;
        if (answer === "stop") {
          stop(work);
          return;
        }
        work.approval = undefined;
        if (pending.type === "live") {
          work.stage = "running";
          pending.reply.resolve(answer);
        } else if (pending.type === "web") {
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
    const previous = work.task;
    const closed = close(work, true);
    emit({ type: "stopped", workId: work.id });
    work.task = (async () => {
      await Promise.all([closed, previous]);
      await audit(work.id, { kind: "finished" }).catch(() =>
        console.error("motu: audit write failed"),
      );
    })();
  }

  const capabilities: Machine["capabilities"] = {};
  const web =
    settings.allowWeb &&
    Object.values(settings.repos).some((repo) => repo.allowWeb);
  for (const agent of AgentSchema.options) {
    const adapter = ports.adapters[agent];
    if (adapter === undefined) continue;
    capabilities[agent] = {
      ...adapter.capabilities,
      ...(adapter.capabilities.web === undefined
        ? {}
        : { web: adapter.capabilities.web && web }),
    };
  }

  function activeWorkIds() {
    return [...works.values()]
      .filter(({ stage }) => stage !== "terminal" && stage !== "completed")
      .map(({ id }) => id);
  }

  async function commandDeployment(
    command: ExecDeployCommand,
    report: (params: MotuDeployReportParams) => Promise<boolean>,
    signal: AbortSignal,
  ) {
    const { deploymentId, repo: name } = command.params;
    const repo = Object.hasOwn(settings.repos, name)
      ? settings.repos[name]
      : undefined;
    const deploy = repo?.deploy;
    let step = "configuration";
    try {
      if (
        repo === undefined ||
        deploy === undefined ||
        repo.remote?.baseBranch !== "main"
      )
        throw new Error("Deployment requires a configured main remote.");
      if (command.method === "exec.deployPrepare") {
        step = "fetch";
        const target = await ports.refreshBase(repo, signal);
        if (!target.ok) throw new Error("Deployment base refresh failed.");
        step = "preview";
        const { from, titles } = await ports.readLive(
          { ...repo, deploy },
          target.base,
          signal,
        );
        if (!signal.aborted)
          await report({
            deploymentId,
            event: {
              type: "prepared",
              from,
              to: target.base,
              activeWorkIds: activeWorkIds(),
              titles: titles.map((title) =>
                cleanText(title, secrets, { maxBytes: 128, singleLine: true }),
              ),
            },
          });
        return;
      }
      step = "request";
      const requested = await ports.requestDeploy(
        deploy,
        command.params,
        signal,
      );
      if (requested === "rejected")
        throw new Error("Deployment unit did not start.");
      if (requested === "unknown") {
        if (!signal.aborted)
          console.warn(
            `motu: deployment ${deploymentId} start was not confirmed`,
          );
        return;
      }
    } catch {
      if (!signal.aborted) {
        console.warn(`motu: deployment ${deploymentId} failed at ${step}`);
        await report({
          deploymentId,
          event: { type: "finished", status: "failed", step },
        });
      }
      return;
    }
    if (!signal.aborted)
      await report({ deploymentId, event: { type: "started" } });
  }

  const stateDirs = new Set(
    Object.values(settings.repos).flatMap(({ deploy }) =>
      deploy === undefined ? [] : [deploy.stateDir],
    ),
  );

  async function watchDeployments(
    report: (params: MotuDeployReportParams) => Promise<boolean>,
    wait: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ) {
    if (stateDirs.size === 0) return;
    while (!signal.aborted) {
      for (const directory of stateDirs) {
        if (signal.aborted) return;
        try {
          const result = await ports.readDeployResult(directory);
          if (result === undefined) continue;
          const { deploymentId, key, status, step } = result;
          if (deploymentId === null)
            console.warn(
              "motu audit: deployment result is missing a deployment ID",
            );
          else if (
            !(await report({
              deploymentId,
              event: { type: "finished", status, step },
            }))
          )
            continue;
          await ports.markDeployReported(directory, key);
        } catch {
          if (!signal.aborted)
            console.warn("motu: could not process deployment result file");
        }
      }
      try {
        // Startup can precede the oneshot's health check result by more than a minute.
        await wait(signal);
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }

  return {
    command: handle,
    commandDeployment,
    watchDeployments,
    async merge(
      target: ExecMergeParams,
      signal: AbortSignal,
    ): Promise<MergeResult> {
      const { workId, repo: name, branch } = target;
      const repo = Object.hasOwn(settings.repos, name)
        ? settings.repos[name]
        : undefined;
      if (repo?.remote === undefined) return "notConfigured";
      if (branch !== `cyclades/${workId}`) return "commitMismatch";
      const onFailure = auditGitFailure({ id: workId, repo }, "git merge");
      try {
        return await ports.fastForwardBase(repo, target, signal, onFailure);
      } catch {
        if (!signal.aborted)
          await onFailure("Git fast-forward did not complete.");
        return "pushFailed";
      }
    },
    chatCommand: chats.command,
    closeChats: chats.closeAll,
    registration() {
      return {
        name: settings.name,
        repos: Object.keys(settings.repos),
        repoFeatures: Object.fromEntries(
          Object.entries(settings.repos).map(([name, repo]) => [
            name,
            {
              merge: repo.remote !== undefined,
              deploy: repo.deploy !== undefined,
              autonomous: false,
            },
          ]),
        ),
        capabilities,
        activeWorkIds: activeWorkIds(),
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
      await Promise.all([
        chats.closeAll(),
        ...[...works.values()].flatMap((work) => [
          close(work, true),
          work.task,
        ]),
      ]);
    },
  };
}
