const $ = (id) => document.getElementById(id);
const pages = {
  overview: loadMachines,
  works: loadWorks,
  sessions: loadSessions,
  telegram: loadTelegram,
  tokens: loadTokens,
};
let page = "overview";
let signedIn = false;
let sessionVersion = 0;
let workId;
let workStream;
let deploymentStream;
const deployments = new Map();
const deploymentCards = new Map();
const preparingMachines = new Set();
let selectedSession;
let sessionStream;
let modelMachines;
const modelPages = ["works", "sessions", "telegram"];
const modelForms = ["dispatch", "switch-session", "group"];

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function notice(message) {
  $("notice").textContent = message;
  $("notice").hidden = message === "";
}

function action(run) {
  return async (event) => {
    event.preventDefault();
    notice("");
    try {
      await run(event);
    } catch (error) {
      notice(error instanceof Error ? error.message : "操作失敗。");
    }
  };
}

function button(text, run, className) {
  const element = node("button", text, className);
  element.type = "button";
  element.addEventListener("click", action(run));
  return element;
}

function form(id, run) {
  const element = $(id);
  element.addEventListener(
    "submit",
    action(async () => {
      const submit = element.querySelector("button:not([type=button])");
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        await run(Object.fromEntries(new FormData(element)));
      } finally {
        submit.disabled = false;
      }
    }),
  );
}

async function api(path, method = "GET", body) {
  const response = await fetch(`/api${path}`, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  if (response.status === 401) {
    showSignedIn(false);
    throw new Error(path === "/login" ? "密碼不正確。" : "請重新登入。");
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message ?? "操作失敗。");
  return data;
}

function clearToken() {
  $("issued-token").value = "";
  $("issued").hidden = true;
}

function clearPairing() {
  $("pair-code").textContent = "";
  $("pair-code").hidden = true;
}

function closeWorkStream() {
  workStream?.close();
  workStream = undefined;
}

function closeDeploymentStream() {
  deploymentStream?.close();
  deploymentStream = undefined;
  deploymentCards.clear();
}

function closeSessionStream() {
  sessionStream?.close();
  sessionStream = undefined;
}

function showSignedIn(value) {
  if (signedIn !== value) sessionVersion += 1;
  signedIn = value;
  $("signin").hidden = value;
  $("console").hidden = !value;
  $("logout").hidden = !value;
  if (!value) {
    closeWorkStream();
    closeSessionStream();
    closeDeploymentStream();
    clearToken();
    clearPairing();
    workId = undefined;
    selectedSession = undefined;
    modelMachines = undefined;
    deployments.clear();
    preparingMachines.clear();
    for (const id of modelForms)
      updateModelFields(id, { model: "", effort: "", fast: false });
    $("work-detail").hidden = true;
    $("session-detail").hidden = true;
    for (const id of [
      "machine-list",
      "work-list",
      "work-event-list",
      "session-list",
      "messages",
      "binding-list",
      "group-list",
      "token-list",
    ])
      $(id).replaceChildren();
  }
}

async function openPage(next, refresh = false) {
  if (next !== page) {
    closeWorkStream();
    closeSessionStream();
    closeDeploymentStream();
    workId = undefined;
    selectedSession = undefined;
    $("work-detail").hidden = true;
    $("session-detail").hidden = true;
    clearToken();
    clearPairing();
  }
  page = next;
  for (const section of document.querySelectorAll(".page"))
    section.hidden = section.id !== next;
  for (const tab of document.querySelectorAll("[data-page]"))
    tab.setAttribute("aria-pressed", String(tab.dataset.page === next));
  await Promise.all([
    pages[next](),
    modelPages.includes(next) && (refresh || modelMachines === undefined)
      ? loadMachines()
      : undefined,
  ]);
}

function renderList(id, entries, empty, render) {
  $(id).replaceChildren(
    ...(entries.length ? entries.map(render) : [node("p", empty, "muted")]),
  );
}

function row(title, detail, ...buttons) {
  const item = node("article", undefined, "row");
  const contents = node("div");
  contents.append(node("p", title), node("small", detail));
  const controls = node("div", undefined, "actions");
  controls.append(...buttons);
  item.append(contents, controls);
  return item;
}

function modelFields(id) {
  const fields = $(id).elements;
  const group = id === "group";
  return {
    agent: fields.namedItem(group ? "defaultAgent" : "agent"),
    model: fields.namedItem(group ? "defaultModel" : "model"),
    effort: fields.namedItem(group ? "defaultEffort" : "effort"),
    fast: fields.namedItem(group ? "defaultFast" : "fast"),
    machine: fields.namedItem("machine"),
  };
}

function replaceOptions(select, entries, value, defaultLabel = "預設") {
  const options = [
    new Option(defaultLabel, ""),
    ...entries.map(([id, label]) => new Option(label, id)),
  ];
  if (value && !entries.some(([id]) => id === value))
    options.push(new Option(`${value}（目前設定）`, value));
  select.replaceChildren(...options);
  select.value = value;
}

function modelLabel(model) {
  const name =
    model.name === model.id ? model.id : `${model.name} (${model.id})`;
  return [name, model.isDefault && "預設", model.supportsFast && "Fast"]
    .filter(Boolean)
    .join(" · ");
}

function updateModelFields(id, selected = {}) {
  const fields = modelFields(id);
  const { agent, machine } = fields;
  const model = selected.model ?? fields.model.value;
  let effort = selected.effort ?? fields.effort.value;
  const capabilities = (modelMachines ?? [])
    .filter(
      (entry) =>
        entry.online &&
        (!machine?.value.trim() || entry.name === machine.value.trim()),
    )
    .flatMap((entry) => {
      const capability = entry.capabilities[agent.value];
      return capability ? [capability] : [];
    });
  const options = new Map();
  for (const capability of capabilities) {
    if (capability.modelCatalog?.length) {
      for (const entry of capability.modelCatalog) {
        const previous = options.get(entry.id);
        options.set(entry.id, {
          ...entry,
          isDefault: previous?.isDefault || entry.isDefault,
          supportsFast: previous?.supportsFast || entry.supportsFast,
        });
      }
    } else {
      for (const id of capability.models ?? [])
        if (!options.has(id)) options.set(id, { id, name: id });
    }
  }
  const defaults = [...options.values()].filter(({ isDefault }) => isDefault);
  const defaultLabel =
    defaults.length === 1
      ? `預設（${modelLabel({ ...defaults[0], isDefault: false })}）`
      : "預設";
  replaceOptions(
    fields.model,
    [...options.values()]
      .filter(({ id }) => id !== "default")
      .map((entry) => [entry.id, modelLabel(entry)]),
    model,
    defaultLabel,
  );

  const available = new Set();
  const modelSupport = capabilities.flatMap((capability) => {
    const catalog = capability.modelCatalog;
    const option = catalog?.find((entry) =>
      model ? entry.id === model : entry.isDefault,
    );
    if (
      model &&
      (catalog?.length
        ? !option
        : capability.models && !capability.models.includes(model))
    )
      return [];
    const levels =
      option?.efforts ??
      (capability.effort === false ? [] : ["off", "low", "medium", "high"]);
    for (const level of levels) available.add(level);
    return [
      {
        levels,
        fast: option ? option.supportsFast === true : capability.fast === true,
      },
    ];
  });
  if (selected.clearUnsupportedEffort && !available.has(effort)) effort = "";
  replaceOptions(
    fields.effort,
    ["off", "low", "medium", "high", "xhigh", "max", "ultra"]
      .filter((level) => available.has(level))
      .map((level) => [level, level]),
    effort,
  );
  if (fields.fast) {
    const supportsFast = modelSupport.some(
      (option) => option.fast && (!effort || option.levels.includes(effort)),
    );
    fields.fast.checked =
      supportsFast && (selected.fast ?? fields.fast.checked);
    fields.fast.disabled = !supportsFast;
    const note = $(id).querySelector("[data-fast-note]");
    note.hidden = supportsFast;
    note.textContent = supportsFast
      ? ""
      : modelSupport.some((option) => option.fast)
        ? "目前的模型與 Effort 組合不支援 Fast。"
        : "目前的模型不支援 Fast。";
  }
}
for (const id of modelForms) {
  $(id).addEventListener("change", ({ target }) => {
    const fields = modelFields(id);
    if (target === fields.agent)
      updateModelFields(id, { model: "", effort: "", fast: false });
    else if ([fields.model, fields.effort, fields.machine].includes(target))
      updateModelFields(id, {
        clearUnsupportedEffort: target === fields.model,
      });
  });
}

async function loadMachines() {
  const version = sessionVersion;
  const { machines } = await api("/machines");
  if (version !== sessionVersion || page !== "overview") return;
  modelMachines = machines;
  deploymentCards.clear();
  for (const id of modelForms) updateModelFields(id);
  renderList("machine-list", machines, "目前沒有已登錄的機器。", (machine) => {
    const card = node("article", undefined, "panel");
    const summary = node("div", undefined, "heading");
    summary.append(
      node("h2", machine.name),
      node(
        "p",
        machine.online ? "在線" : "離線",
        machine.online ? "online" : "muted",
      ),
    );
    card.append(
      summary,
      node("p", `Repos：${machine.repos.join("、") || "無"}`),
    );
    for (const agent of ["claude", "codex", "gemini"]) {
      const capabilities = machine.capabilities[agent];
      if (!capabilities) {
        card.append(node("p", `${agent}：無法使用`, "muted"));
        continue;
      }
      const supported = [
        capabilities.steer && "可傳話",
        capabilities.resume && "可接續",
        capabilities.pausableApproval && "支援暫停核准",
        capabilities.web && "支援網路",
        capabilities.effort && "可調 Effort",
        capabilities.modelCatalog &&
          `${capabilities.modelCatalog.length} 個模型`,
        (capabilities.fast ||
          capabilities.modelCatalog?.some(
            ({ supportsFast }) => supportsFast,
          )) &&
          "支援 Fast",
      ].filter(Boolean);
      const details = node("details");
      details.append(
        node("summary", `${agent}：${supported.join("、") || "可派工"}`),
        node("pre", JSON.stringify(capabilities, null, 2)),
      );
      card.append(details);
    }
    if (
      machine.repos.some(
        (repo) => machine.repoFeatures?.[repo]?.deploy === true,
      )
    ) {
      const area = node("section");
      deploymentCards.set(machine.id, { area, machine });
      card.append(area);
      renderDeployment(machine.id);
    }
    return card;
  });
  if (deploymentCards.size > 0 && deploymentStream === undefined)
    openDeploymentStream();
}

function openDeploymentStream() {
  const stream = new EventSource("/api/deployments/events");
  deploymentStream = stream;
  stream.addEventListener("message", (message) => {
    if (deploymentStream !== stream) return;
    const update = JSON.parse(message.data);
    const current = deployments.get(update.machineId);
    if (
      current &&
      current.deploymentId !== update.deploymentId &&
      (current.state === "ready" || current.state === "deploying") &&
      update.state !== "ready" &&
      update.state !== "deploying"
    )
      return;
    deployments.set(update.machineId, update);
    renderDeployment(update.machineId);
  });
  const refreshCards = () => {
    if (deploymentStream === stream)
      for (const id of deploymentCards.keys()) renderDeployment(id);
  };
  stream.addEventListener("ready", refreshCards);
  stream.addEventListener("error", refreshCards);
}

function renderDeployment(id) {
  const card = deploymentCards.get(id);
  if (card === undefined) return;
  const { area, machine } = card;
  const update = deployments.get(id);
  const online =
    deploymentStream?.readyState === EventSource.OPEN && machine.online;
  const busy = preparingMachines.has(id);
  area.replaceChildren(node("h3", "部署"));
  const actions = node("div", undefined, "actions");
  area.append(actions);
  for (const repo of machine.repos.filter(
    (name) => machine.repoFeatures?.[name]?.deploy === true,
  )) {
    const preview = button(`預覽 ${repo}`, async () => {
      preparingMachines.add(id);
      renderDeployment(id);
      try {
        await api("/deployments", "POST", { machine: machine.name, repo });
      } finally {
        preparingMachines.delete(id);
        renderDeployment(id);
      }
    });
    preview.disabled = !online || busy || update?.state === "deploying";
    actions.append(preview);
  }

  if (update === undefined) return;
  const { state, deploymentId, preview, repo, step } = update;
  const target = preview?.to.slice(0, 8) ?? "";
  const messages = {
    ready: `${repo} 部署預覽`,
    deploying: `${repo} 正在部署 ${target}`,
    succeeded: `${repo} 已部署 ${target}`,
    rolledBack: `${repo} 部署失敗，已回滾`,
    failed: `${repo} 部署失敗`,
    cancelled: `${repo} 已取消部署`,
  };
  const status = node("p", messages[state] + (step ? `（步驟：${step}）` : ""));
  status.setAttribute("role", "status");
  area.append(status);
  if (state === "ready" && preview) {
    area.append(node("p", `上線：${preview.from}\n目標：${preview.to}`));
    if (preview.titles.length > 0) {
      const titles = node("ul");
      titles.append(...preview.titles.map((title) => node("li", title)));
      area.append(titles);
    }
    area.append(
      node("p", `進行中的工作：${preview.activeWorkIds.join("、") || "無"}`),
    );
  }
  const run = (label, method, enabled) => {
    const control = button(label, async () => {
      control.disabled = true;
      try {
        await api(`/deployments/${method}`, "POST", { deploymentId });
      } finally {
        renderDeployment(id);
      }
    });
    control.disabled = !enabled;
    actions.append(control);
  };
  if (state === "ready" && preview) {
    if (preview.activeWorkIds.length === 0) run("部署", "confirm", online);
    run("取消", "cancel", true);
  }
  if (state === "deploying") run("重設卡住的部署", "reset", true);
}

async function loadWorks() {
  const { works } = await api("/works");
  renderList("work-list", works, "目前沒有工作。", (work) =>
    row(
      `${work.repo} · ${work.agent}`,
      `${work.state} · ${work.id}`,
      button("查看", () => openWork(work.id)),
    ),
  );
}

async function openWork(id) {
  closeWorkStream();
  workId = id;
  $("work-detail").hidden = false;
  $("stop-work").disabled = true;
  const mergeButton = $("merge-work");
  const mergeStatus = $("merge-status");
  mergeButton.hidden = true;
  mergeButton.disabled = false;
  mergeStatus.hidden = true;
  mergeStatus.textContent = "";
  $("work-title").textContent = "工作詳情";
  $("work-state").textContent = "";
  $("stream-status").textContent = "連接事件串流";
  $("work-event-list").replaceChildren();
  const questions = new Map();
  const answered = new Set();
  let latest;
  let completedCommit;
  let mergeUpdate;
  let revision = 0;
  const stream = new EventSource(`/api/works/${id}/events`);
  workStream = stream;
  const machineList = api("/machines");

  async function loadState() {
    const request = ++revision;
    const [{ work }, { machines }] = await Promise.all([
      api(`/works/${id}`),
      machineList,
    ]);
    if (workStream !== stream || request !== revision) return;
    $("work-title").textContent = `${work.repo} · ${work.agent}`;
    $("work-state").textContent = `${work.state} · ${work.id}`;
    $("stop-work").disabled = ["completed", "failed", "stopped"].includes(
      work.state,
    );
    const machine = machines.find(({ id }) => id === work.machineId);
    mergeButton.hidden =
      work.state !== "completed" ||
      completedCommit === undefined ||
      machine?.repoFeatures?.[work.repo]?.merge !== true ||
      mergeUpdate?.state === "merged";
    if (completedCommit !== undefined)
      mergeButton.textContent = `合併 ${completedCommit.slice(0, 8)} 到預設 branch`;
    for (const [questionId, question] of questions) {
      const awaiting =
        question.type === "needsDecision"
          ? work.state === "awaitingDecision"
          : ["awaitingApproval", "paused", "idleWithTodo"].includes(work.state);
      question.controls.hidden =
        !awaiting || latest !== questionId || answered.has(questionId);
    }
  }

  mergeButton.onclick = action(async () => {
    const commit = completedCommit;
    if (workStream !== stream || mergeButton.disabled || !commit) return;
    mergeButton.disabled = true;
    try {
      const { mergeId } = await api(`/works/${id}/merge`, "POST", { commit });
      if (workStream !== stream || mergeUpdate?.mergeId === mergeId) return;
      mergeStatus.textContent = "已送出合併請求。";
      mergeStatus.hidden = false;
    } catch (error) {
      if (workStream === stream) mergeButton.disabled = false;
      throw error;
    }
  });

  async function answer(path, body, questionId) {
    await api(`/works/${id}/${path}`, "POST", body);
    answered.add(questionId);
    await loadState();
  }

  stream.addEventListener("ready", () => {
    if (workStream === stream) $("stream-status").textContent = "即時連線中";
  });
  stream.addEventListener("merge.update", (message) => {
    if (workStream !== stream) return;
    const update = JSON.parse(message.data);
    mergeUpdate = update;
    mergeButton.disabled = false;
    if (update.state === "merged") {
      mergeButton.hidden = true;
      mergeStatus.textContent = `已合併 ${update.commit.slice(0, 8)}。`;
    } else {
      const reason = {
        notFastForward: "預設 branch 已前進，請先將工作 rebase 到最新版本。",
        commitMismatch: "遠端工作 branch 的最新 commit 已變更。",
        pushFailed: "Git 操作失敗。",
        notConfigured: "機器尚未設定此 repo 的 remote。",
        interrupted: "機器連線中斷，可以再次按下合併。",
      }[update.reason];
      mergeStatus.textContent = `合併失敗。${reason ?? ""}`;
    }
    mergeStatus.hidden = false;
  });
  stream.addEventListener("error", () => {
    if (workStream !== stream) return;
    $("stream-status").textContent =
      stream.readyState === EventSource.CLOSED
        ? "事件串流已停止"
        : "事件串流重新連線中";
    api("/me").catch(() => {
      if (!signedIn) notice("請重新登入。");
    });
  });
  stream.addEventListener(
    "message",
    action(async (message) => {
      if (workStream !== stream) return;
      const { seq, event } = JSON.parse(message.data);
      if (event.type === "completed") {
        const { branch, commit } = event.output;
        completedCommit =
          branch === `cyclades/${id}` &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
            ? commit
            : undefined;
      }
      const item = node("article", undefined, "event");
      item.append(node("h2", `#${seq} · ${event.type}`));
      const controls = node("div", undefined, "actions");
      if (event.type === "needsDecision") {
        item.append(node("p", event.question));
        if (event.hint) item.append(node("p", event.hint, "muted"));
        for (const option of event.options ?? [])
          controls.append(
            button(option, () =>
              answer(
                "decision",
                { decisionId: event.decisionId, text: option },
                event.decisionId,
              ),
            ),
          );
        const response = node("input");
        response.required = true;
        response.setAttribute("aria-label", "自訂決策回答");
        response.placeholder = "自訂回答";
        controls.append(
          response,
          button("送出決策", async () => {
            if (response.reportValidity())
              await answer(
                "decision",
                { decisionId: event.decisionId, text: response.value },
                event.decisionId,
              );
          }),
        );
        latest = event.decisionId;
      } else if (
        event.type === "needsApproval" ||
        event.type === "approvalExpired"
      ) {
        item.append(node("pre", JSON.stringify(event.action, null, 2)));
        if (event.reason) item.append(node("p", event.reason));
        const answers =
          event.type === "approvalExpired"
            ? [["allow", "允許"]]
            : [
                ["allow", "允許"],
                ["deny", "拒絕"],
                ["stop", "停止"],
              ];
        for (const [value, label] of answers)
          controls.append(
            button(label, () =>
              answer(
                "approval",
                { approvalId: event.approvalId, answer: value },
                event.approvalId,
              ),
            ),
          );
        latest = event.approvalId;
      } else {
        item.append(node("pre", JSON.stringify(event, null, 2)));
      }
      if (latest && controls.childElementCount) {
        const previous = questions.get(latest);
        if (previous) previous.controls.hidden = true;
        controls.hidden = true;
        questions.set(latest, { controls, type: event.type });
        item.append(controls);
      }
      $("work-event-list").append(item);
      if (event.type !== "toolCall" && event.type !== "usage")
        await loadState();
    }),
  );
  await loadState();
}

async function loadSessions() {
  const { sessions } = await api("/sessions");
  renderList("session-list", sessions, "目前沒有聊天 Session。", (session) =>
    row(
      `${session.scope.bot} · ${session.scope.chatId}`,
      `${session.scope.kind} · ${session.agent} · ${session.active ? "使用中" : "已封存"}`,
      button("查看紀錄", () => openSession(session)),
    ),
  );
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
}

function formatCount(value) {
  return value.toLocaleString("en-US");
}

function renderTrace(trace, failed) {
  const details = node("details", undefined, "trace");
  const summaryParts = [];
  if (failed) summaryParts.push("失敗");
  summaryParts.push(trace.agent);
  if (trace.model) summaryParts.push(trace.model);
  if (trace.effort) summaryParts.push(`effort=${trace.effort}`);
  if (trace.fast === true) summaryParts.push("fast");
  summaryParts.push(formatDuration(trace.durationMs));
  summaryParts.push(
    trace.calls.length > 0 ? `${trace.calls.length} 次工具呼叫` : "無工具呼叫",
  );
  if (trace.usage) {
    summaryParts.push(
      `${formatCount(trace.usage.inputTokens)} / ${formatCount(trace.usage.outputTokens)} tok`,
    );
    if (trace.usage.costUsd !== undefined && trace.usage.costUsd > 0)
      summaryParts.push(`$${trace.usage.costUsd.toFixed(4)}`);
  }
  details.append(node("summary", summaryParts.join(" · ")));

  const body = node("div", undefined, "trace-body");
  const meta = node("div", undefined, "trace-meta");
  const entries = [
    `Agent：${trace.agent}`,
    trace.model && `Model：${trace.model}`,
    trace.effort && `Effort：${trace.effort}`,
    trace.fast === true && "Fast：開啟",
    `Mode：${trace.mode}`,
    trace.machine && `機器：${trace.machine}`,
    `耗時：${formatDuration(trace.durationMs)}`,
    trace.turns !== undefined && `Turns：${trace.turns}`,
    trace.handoffCount && `Handoff：帶入前 ${trace.handoffCount} 則對話`,
    trace.usage &&
      `Tokens：in ${formatCount(trace.usage.inputTokens)} / out ${formatCount(trace.usage.outputTokens)}`,
    trace.usage?.costUsd !== undefined &&
      trace.usage.costUsd > 0 &&
      `費用：$${trace.usage.costUsd.toFixed(4)}`,
  ].filter(Boolean);
  for (const text of entries) meta.append(node("span", text));
  body.append(meta);

  if (trace.error) body.append(node("p", `錯誤：${trace.error}`, "notice"));

  if (trace.calls.length > 0) {
    const list = node("ol", undefined, "trace-calls");
    for (const [index, call] of trace.calls.entries()) {
      const li = node("li", undefined, "trace-call");
      const head = node("div", undefined, "trace-call-head");
      const statusClass =
        call.status === "ok"
          ? "badge badge-ok"
          : call.status === "denied"
            ? "badge badge-denied"
            : "badge badge-error";
      head.append(
        node("span", `#${index + 1}`, "muted"),
        node("code", call.name),
        node("span", call.status, statusClass),
      );
      if (call.durationMs !== undefined)
        head.append(node("span", formatDuration(call.durationMs), "muted"));
      li.append(head);
      if (call.summary) li.append(node("small", call.summary));
      list.append(li);
    }
    body.append(list);
  } else {
    body.append(node("p", "本次未呼叫工具。", "muted"));
  }

  details.append(body);
  return details;
}

function renderMessage(message) {
  const item = node(
    "article",
    undefined,
    message.failed ? "event failed" : "event",
  );
  const head = node("div", undefined, "heading");
  const title = node("div", undefined, "actions");
  title.append(node("h2", message.speaker ?? message.role));
  if (message.failed) title.append(node("span", "失敗", "badge badge-error"));
  head.append(title, node("small", message.createdAt, "muted"));
  item.append(head, node("pre", message.text));
  if (message.trace) item.append(renderTrace(message.trace, message.failed));
  return item;
}

async function openSession(session) {
  closeSessionStream();
  selectedSession = session;
  $("session-title").textContent =
    `${session.scope.bot} · ${session.scope.chatId}`;
  $("session-stream-status").textContent = "連接即時串流";
  $("session-detail").hidden = false;
  $("messages").replaceChildren();
  $("switch-session").hidden = !session.active;
  modelFields("switch-session").agent.value = session.agent;
  updateModelFields("switch-session", {
    model: session.model ?? "",
    effort: session.effort ?? "",
    fast: session.fast === true,
  });

  let pending = false;
  let revision = 0;

  async function loadMessages() {
    const request = ++revision;
    const { messages } = await api(`/sessions/${session.id}/messages`);
    if (selectedSession?.id !== session.id || request !== revision) return;
    const nodes = messages.length
      ? messages.map(renderMessage)
      : [node("p", "這個 Session 還沒有聊天紀錄。", "muted")];
    if (pending) {
      const card = node("article", undefined, "event event-pending");
      card.append(node("p", "Agent 處理中…", "muted"));
      nodes.push(card);
    }
    $("messages").replaceChildren(...nodes);
  }

  const stream = new EventSource(`/api/sessions/${session.id}/events`);
  sessionStream = stream;
  stream.addEventListener("ready", () => {
    if (sessionStream === stream)
      $("session-stream-status").textContent = "即時連線中";
  });
  stream.addEventListener("error", () => {
    if (sessionStream !== stream) return;
    $("session-stream-status").textContent =
      stream.readyState === EventSource.CLOSED
        ? "即時串流已停止"
        : "即時串流重新連線中";
    api("/me").catch(() => {
      if (!signedIn) notice("請重新登入。");
    });
  });
  stream.addEventListener(
    "message",
    action(async (event) => {
      if (sessionStream !== stream) return;
      const notification = JSON.parse(event.data);
      pending = Boolean(notification.started);
      await loadMessages();
      if (!pending) await loadSessions();
    }),
  );

  await loadMessages();
}

async function loadTelegram() {
  const [{ bindings }, { groups }] = await Promise.all([
    api("/bindings"),
    api("/groups"),
  ]);
  renderList(
    "binding-list",
    bindings,
    "目前沒有綁定帳號。",
    ({ channel, bot, account }) =>
      row(
        bot,
        `使用者 ID ${account}`,
        button(
          "解除綁定",
          async () => {
            await api("/bindings", "DELETE", { channel, bot, account });
            await loadTelegram();
          },
          "danger",
        ),
      ),
  );
  renderList("group-list", groups, "目前沒有白名單群組。", (group) =>
    row(
      group.title ?? group.chatId,
      `${group.bot} · ${group.chatId} · ${group.trigger} · ${group.defaultAgent}${group.webSearch ? " · 網路搜尋" : ""}`,
      button("編輯", () => {
        for (const field of $("group").elements)
          if (
            field.name &&
            ![
              "defaultModel",
              "defaultEffort",
              "defaultFast",
              "webSearch",
            ].includes(field.name)
          )
            field.value = group[field.name] ?? "";
        $("group").elements.namedItem("webSearch").checked =
          group.webSearch === true;
        updateModelFields("group", {
          model: group.defaultModel ?? "",
          effort: group.defaultEffort ?? "",
          fast: group.defaultFast === true,
        });
        $("group").elements.namedItem("bot").focus();
      }),
      button(
        "移除",
        async () => {
          const { channel, bot, chatId } = group;
          await api("/groups", "DELETE", { channel, bot, chatId });
          await loadTelegram();
        },
        "danger",
      ),
    ),
  );
}

async function loadTokens() {
  const { tokens } = await api("/tokens");
  renderList("token-list", tokens, "目前沒有 token。", (token) =>
    row(
      `${token.name} · ${token.role}`,
      `${token.id} · ${token.createdAt}`,
      button(
        "撤銷",
        async () => {
          await api(`/tokens/${token.id}`, "DELETE");
          await loadTokens();
        },
        "danger",
      ),
    ),
  );
}

for (const tab of document.querySelectorAll("[data-page]"))
  tab.addEventListener(
    "click",
    action(() => openPage(tab.dataset.page)),
  );
for (const refresh of document.querySelectorAll("[data-refresh]"))
  refresh.addEventListener(
    "click",
    action(() => openPage(page, true)),
  );

form("login", async ({ password }) => {
  $("login").reset();
  await api("/login", "POST", { password });
  showSignedIn(true);
  await openPage("overview");
});
$("logout").addEventListener(
  "click",
  action(async () => {
    await api("/logout", "POST");
    showSignedIn(false);
  }),
);
form("dispatch", async (fields) => {
  const { work } = await api(
    "/works",
    "POST",
    Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== ""),
    ),
  );
  $("dispatch").reset();
  updateModelFields("dispatch");
  await loadWorks();
  await openWork(work.id);
});
$("stop-work").addEventListener(
  "click",
  action(async () => {
    if (workId) await api(`/works/${workId}/stop`, "POST");
  }),
);
form("switch-session", async ({ agent, model, effort, fast }) => {
  if (!selectedSession) return;
  const { session } = await api("/sessions/switch", "POST", {
    scope: selectedSession.scope,
    agent,
    model: model || null,
    effort: effort || null,
    fast: fast === "on",
  });
  await loadSessions();
  await openSession(session);
});
$("new-session").addEventListener(
  "click",
  action(async () => {
    if (!selectedSession) return;
    const { session } = await api("/sessions/new", "POST", {
      scope: selectedSession.scope,
    });
    await loadSessions();
    await openSession(session);
  }),
);
form("bind", async (fields) => {
  await api("/bindings", "POST", { channel: "telegram", ...fields });
  await loadTelegram();
});
form("pair", async (fields) => {
  const version = sessionVersion;
  clearPairing();
  const { code, expiresAt } = await api("/pairings", "POST", {
    channel: "telegram",
    ...fields,
  });
  if (version !== sessionVersion || page !== "telegram") return;
  $("pair-code").textContent = `${code} · ${expiresAt}`;
  $("pair-code").hidden = false;
});
form(
  "group",
  async ({
    title,
    defaultModel,
    defaultEffort,
    defaultFast,
    machine,
    webSearch,
    ...fields
  }) => {
    await api("/groups", "POST", {
      channel: "telegram",
      ...fields,
      title: title || undefined,
      defaultModel: defaultModel || null,
      defaultEffort: defaultEffort || null,
      defaultFast: defaultFast === "on",
      machine: machine || null,
      webSearch: webSearch === "on",
    });
    $("group").reset();
    updateModelFields("group");
    await loadTelegram();
  },
);
form("issue", async (fields) => {
  const version = sessionVersion;
  clearToken();
  const { token } = await api("/tokens", "POST", fields);
  if (version !== sessionVersion || page !== "tokens") return;
  $("issued-token").value = token;
  $("issued").hidden = false;
  $("issued-token").select();
  await loadTokens();
});
$("hide-token").addEventListener("click", clearToken);

async function restore() {
  const response = await fetch("/api/me");
  showSignedIn(response.ok);
  if (response.ok) {
    try {
      await openPage("overview");
    } catch (error) {
      notice(error instanceof Error ? error.message : "無法載入機器清單。");
    }
  }
}
restore().catch(() => {
  showSignedIn(false);
  notice("無法連線至 Web Admin。");
});
