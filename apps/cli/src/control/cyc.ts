import type {
  ClientInput,
  EventRecord,
  MergeId,
  MergeUpdate,
  Result,
  TelegramGroup,
  Work,
  WorkId,
} from "@cyclades/contract";
import type { connectDelos, DelosClient } from "@cyclades/delos/client";

type Connect = typeof connectDelos;
type CliPorts = {
  connect: Connect;
  print(text: string): void;
  error(text: string): void;
  event(record: EventRecord): void;
  ask: ((question: string, signal: AbortSignal) => Promise<string>) | undefined;
  delay(ms: number, signal: AbortSignal): Promise<void>;
};

type Question = Extract<
  EventRecord["event"],
  { type: "needsDecision" | "needsApproval" }
>;
type Request = Parameters<DelosClient["request"]>[0];
export type WorkRef =
  | { kind: "id"; workId: WorkId }
  | { kind: "prefix"; prefix: string };
export type Command =
  | Exclude<Request, { type: "stop" | "send" | "merge" }>
  | { type: "show"; work: WorkRef }
  | { type: "stop"; work: WorkRef }
  | { type: "merge"; work: WorkRef }
  | { type: "send"; work: WorkRef; text: string }
  | { type: "watch"; work: WorkRef | undefined };

async function resolveWorkRef(
  client: DelosClient,
  ref: WorkRef,
  ports: CliPorts,
  signal: AbortSignal,
): Promise<WorkId | undefined> {
  if (ref.kind === "id") return ref.workId;
  const result = await client.request({ type: "works" }, signal);
  if (!result.ok) {
    ports.error(result.error.message);
    return undefined;
  }
  if (result.value.type !== "works") {
    ports.error("Unexpected delos work list.");
    return undefined;
  }
  const matches = result.value.works.filter((work) =>
    work.id.startsWith(ref.prefix),
  );
  if (matches.length === 0) {
    ports.error("Work not found.");
    return undefined;
  }
  const [match] = matches;
  if (matches.length > 1 || match === undefined) {
    ports.error("Multiple works match that prefix; specify the full work ID.");
    return undefined;
  }
  return match.id;
}

function workSummary(work: Work) {
  return `${work.id} ${work.repo} ${work.state} agent=${work.agent} model=${work.model ?? "default"} effort=${work.effort ?? "default"}`;
}

function groupSummary(group: TelegramGroup): string {
  const title =
    group.title === null
      ? ""
      : ` ${JSON.stringify(group.title.replace(/[\p{Cc}\p{Cf}]/gu, ""))}`;
  return `${group.channel} bot=${group.bot} chat=${group.chatId} trigger=${group.trigger} agent=${group.defaultAgent} model=${group.defaultModel ?? "default"} effort=${group.defaultEffort ?? "default"} machine=${group.machine ?? "default"}${title}`;
}

function printResult(
  result: Result,
  command: Request,
  ports: CliPorts,
): boolean {
  if (!result.ok) {
    ports.error(result.error.message);
    return false;
  }
  const value = result.value;
  switch (value.type) {
    case "machines":
      for (const machine of value.machines) {
        ports.print(
          machine.name +
            (machine.online ? " online " : " offline ") +
            machine.repos.join(", "),
        );
        for (const [agent, capabilities] of Object.entries(
          machine.capabilities,
        ))
          ports.print(`  ${agent} ${JSON.stringify(capabilities)}`);
      }
      break;
    case "works":
      for (const work of value.works)
        ports.print(
          workSummary(work) +
            (["awaitingDecision", "awaitingApproval", "paused"].includes(
              work.state,
            )
              ? " (waiting for you)"
              : ""),
        );
      break;
    case "work":
      ports.print(
        command.type === "start" ? value.work.id : workSummary(value.work),
      );
      break;
    case "events":
      for (const record of value.events) ports.event(record);
      break;
    case "pairing":
      ports.print(`${value.code} (expires ${value.expiresAt})`);
      break;
    case "ok":
      if (command.type === "removeGroup")
        ports.print(
          `Removed ${command.channel} bot=${command.bot} chat=${command.chatId}`,
        );
      break;
    case "binding":
      ports.print(
        `${value.binding.channel} bot=${value.binding.bot} account=${value.binding.account}`,
      );
      break;
    case "bindings":
      for (const { channel, bot, account } of value.bindings)
        ports.print(`${channel} bot=${bot} account=${account}`);
      break;
    case "group":
      ports.print(groupSummary(value.group));
      break;
    case "groups":
      for (const group of value.groups) ports.print(groupSummary(group));
      break;
    case "chatTurn":
    case "mergeRequested":
    case "chatSession":
    case "chatSessions":
    case "chatHistory":
    case "tokens":
    case "issuedToken":
      ports.error("Unexpected delos response.");
      return false;
    default: {
      const unreachable: never = value;
      return unreachable;
    }
  }
  return true;
}

export async function runCyc(
  command: Command,
  connection: Parameters<Connect>[0],
  ports: CliPorts,
  signal: AbortSignal,
): Promise<boolean> {
  if (command.type !== "watch") {
    const connected = await ports.connect({ ...connection, signal });
    if (!connected.ok) {
      ports.error(connected.error.message);
      return false;
    }
    using client = connected.value;
    if (command.type === "merge")
      return await mergeWork(client, command.work, ports, signal);
    if (command.type === "show") {
      const workId = await resolveWorkRef(client, command.work, ports, signal);
      if (workId === undefined) return false;
      const status = { type: "status", workId } as const;
      if (!printResult(await client.request(status, signal), status, ports))
        return false;
      const history = { type: "events", workId } as const;
      return printResult(await client.request(history, signal), history, ports);
    }
    if (command.type === "stop") {
      const workId = await resolveWorkRef(client, command.work, ports, signal);
      if (workId === undefined) return false;
      const request = { type: "stop", workId } as const;
      return printResult(await client.request(request, signal), request, ports);
    }
    if (command.type === "send") {
      const workId = await resolveWorkRef(client, command.work, ports, signal);
      if (workId === undefined) return false;
      const request = { type: "send", workId, text: command.text } as const;
      return printResult(await client.request(request, signal), request, ports);
    }
    return printResult(await client.request(command, signal), command, ports);
  }

  let watchWorkId: WorkId | undefined =
    command.work?.kind === "id" ? command.work.workId : undefined;
  let seq = 0;
  let delay = 100;
  const questions: (EventRecord & { event: Question })[] = [];
  while (!signal.aborted) {
    const connected = await ports.connect({ ...connection, signal });
    if (!connected.ok && connected.error.code !== "unavailable") {
      ports.error(connected.error.message);
      return false;
    }
    if (connected.ok) {
      using client = connected.value;
      if (command.work !== undefined && watchWorkId === undefined) {
        watchWorkId = await resolveWorkRef(client, command.work, ports, signal);
        if (watchWorkId === undefined) return false;
      }
      const disconnected = new AbortController();
      const sessionSignal = AbortSignal.any([signal, disconnected.signal]);
      const ended = client.closed.then(() => disconnected.abort());
      let answering: Promise<void> | undefined;
      const drain = () => {
        if (
          answering !== undefined ||
          ports.ask === undefined ||
          questions.length === 0
        )
          return;
        answering = answerQuestions(client, questions, ports, sessionSignal)
          .catch(() => {
            if (!sessionSignal.aborted)
              ports.error("Unable to read interactive input.");
          })
          .finally(() => {
            answering = undefined;
          });
      };
      const subscription = await client.subscribe(
        {
          workId: watchWorkId,
          afterSeq: seq,
          onMerge(update) {
            if (update.state === "merged")
              ports.print(`Merged ${update.workId} at ${update.commit}.`);
            else if (update.state === "failed")
              ports.error(
                `Merge of ${update.workId} failed: ${update.reason}.`,
              );
            return undefined;
          },
        },
        (record) => {
          if (record.seq <= seq) return;
          seq = record.seq;
          ports.event(record);
          if (
            ports.ask !== undefined &&
            (record.event.type === "needsDecision" ||
              record.event.type === "needsApproval")
          ) {
            questions.push({ ...record, event: record.event });
            drain();
          }
        },
        sessionSignal,
      );
      if (subscription.ok) {
        delay = 100;
        drain();
        await new Promise<void>((resolve) => {
          if (sessionSignal.aborted) resolve();
          else
            sessionSignal.addEventListener("abort", () => resolve(), {
              once: true,
            });
        });
      }
      disconnected.abort();
      await answering;
      if (!subscription.ok && subscription.error.code !== "unavailable") {
        ports.error(subscription.error.message);
        return false;
      }
      client[Symbol.dispose]();
      await ended;
    }
    if (!signal.aborted) await ports.delay(delay, signal);
    delay = Math.min(delay * 2, 5_000);
  }
  return true;
}

async function mergeWork(
  client: DelosClient,
  ref: WorkRef,
  ports: CliPorts,
  signal: AbortSignal,
): Promise<boolean> {
  if (ports.ask === undefined) {
    ports.error("Merge requires an interactive terminal.");
    return false;
  }
  const workId = await resolveWorkRef(client, ref, ports, signal);
  if (workId === undefined) return false;
  const history = await client.request({ type: "events", workId }, signal);
  if (!history.ok) {
    ports.error(history.error.message);
    return false;
  }
  const events = history.value.type === "events" ? history.value.events : [];
  const latest = events.findLast(
    ({ event }) => event.type === "completed",
  )?.event;
  const commit =
    latest?.type === "completed" ? latest.output.commit : undefined;
  if (commit === undefined || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
    ports.error("Work has no completed commit to merge.");
    return false;
  }
  const answer = await ports.ask(
    `Fast-forward the base branch with ${commit} from work ${workId}? [y/N] `,
    signal,
  );
  if (signal.aborted || !/^y(?:es)?$/i.test(answer.trim())) return false;

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(250_000)]);
  const finished = Promise.withResolvers<MergeUpdate | undefined>();
  const early = new Map<MergeId, MergeUpdate>();
  let mergeId: MergeId | undefined;
  const subscription = await client.subscribe(
    {
      workId,
      afterSeq: events.at(-1)?.seq ?? 0,
      onMerge(update) {
        if (update.state === "requested") return undefined;
        if (mergeId === undefined) early.set(update.mergeId, update);
        else if (update.mergeId === mergeId) finished.resolve(update);
        return undefined;
      },
    },
    () => undefined,
    deadline,
  );
  if (!subscription.ok) {
    ports.error(subscription.error.message);
    return false;
  }
  const result = await client.merge(workId, commit, deadline);
  if (!result.ok || result.value.type !== "mergeRequested") {
    ports.error(
      result.ok ? "Unexpected delos merge response." : result.error.message,
    );
    return false;
  }
  mergeId = result.value.mergeId;
  const cancel = () => finished.resolve(undefined);
  using _wait = {
    [Symbol.dispose]: () => deadline.removeEventListener("abort", cancel),
  };
  deadline.addEventListener("abort", cancel, { once: true });
  if (deadline.aborted) cancel();
  void client.closed.then(cancel);
  const update = early.get(mergeId) ?? (await finished.promise);
  if (update?.state !== "merged") {
    ports.error(
      update?.state === "failed"
        ? `Merge failed: ${update.reason}.`
        : "Merge result was not received. Check with cyc watch.",
    );
    return false;
  }
  ports.print(`Merged ${workId} at ${commit}.`);
  return true;
}

async function answerQuestions(
  client: DelosClient,
  queue: (EventRecord & { event: Question })[],
  ports: CliPorts,
  signal: AbortSignal,
) {
  const ask = ports.ask;
  if (ask === undefined) return;
  while (!signal.aborted) {
    const record = queue[0];
    if (record === undefined) return;
    const { event } = record;
    const status = await client.request(
      { type: "status", workId: event.workId },
      signal,
    );
    if (signal.aborted) return;
    const state =
      status.ok && status.value.type === "work"
        ? status.value.work.state
        : undefined;
    const awaiting =
      event.type === "needsDecision"
        ? state === "awaitingDecision"
        : state === "paused" || state === "awaitingApproval";
    if (!awaiting) {
      queue.shift();
      continue;
    }
    const history = await client.request(
      { type: "events", workId: event.workId, afterSeq: record.seq },
      signal,
    );
    if (signal.aborted) return;
    if (
      !history.ok ||
      history.value.type !== "events" ||
      history.value.events.some(({ event }) =>
        [
          "needsDecision",
          "needsApproval",
          "completed",
          "failed",
          "stopped",
        ].includes(event.type),
      )
    ) {
      queue.shift();
      continue;
    }

    const text = (
      await ask(
        event.type === "needsApproval"
          ? "Approval [allow/deny/stop]> "
          : "Decision> ",
        signal,
      )
    ).trim();
    if (signal.aborted) return;
    let command: Extract<
      ClientInput,
      { type: "answerDecision" | "answerApproval" }
    >;
    if (event.type === "needsApproval") {
      if (text !== "allow" && text !== "deny" && text !== "stop") continue;
      command = {
        type: "answerApproval",
        workId: event.workId,
        approvalId: event.approvalId,
        answer: text,
      };
    } else {
      if (!text) continue;
      command = {
        type: "answerDecision",
        workId: event.workId,
        decisionId: event.decisionId,
        text,
      };
    }
    const result = await client.request(command, signal);
    if (signal.aborted) return;
    if (!result.ok) ports.error(result.error.message);
    queue.shift();
  }
}
