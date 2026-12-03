"use strict";

const $ = id => document.getElementById(id);
const visible = (id, show) => $(id).classList.toggle("hidden", !show);
const label = (id, text) => { $(id).textContent = text; };
const basename = path => path?.split(/[/\\]/).filter(Boolean).at(-1) || "默认工作目录";
const title = thread => thread.name || thread.preview || "新会话";

let snapshot = {};
let account = null;
let login = null;
let workspace = "";
let active = "";
let threads = [];
let cursor = "";
let epoch = 0;
let seq = 0;
let sending = false;
let loading = false;
let steering = false;
let reverting = false;
let track = new Map();
let latestTurn = null;
let pending = [];
let selection = 0;
let approvalKey = "";
let models = [];
let commandIndex = 0;
let commandsDismissed = false;
const drafts = new Map();
const modelChoices = new Map();

const effortLabels = {
  none: "无推理", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高",
};

let collaborationMode = "";
let fastMode = null;
let commandPending = false;
let quotaBuckets = new Map();
let quotaGeneration = 0;
let quotaRefreshAt = 0;

const slashCommands = [
  ["model", "选择模型，可附带模型 ID", argument => {
    if (!argument) return $("model").focus();
    const model = models.find(model => model.model === argument);
    if (!model && argument !== "default") throw new Error("模型列表中没有该模型");
    $("model").value = model?.model || "";
    renderEfforts();
    saveThreadChoice();
  }],
  ["effort reasoning", "选择推理强度", () => {
    if ($("effort").disabled) throw new Error("当前模型没有可选的推理强度");
    $("effort").focus();
  }],
  ["fast", "切换模型支持的快速档", () => {
    if (!fastMode && !fastTier()) throw new Error("当前模型没有提供快速档");
    fastMode = !fastMode;
    notice(fastMode ? "快速档已开启" : "已切换到标准速度");
  }],
  ["plan", "切换计划模式，可附带任务", async argument => {
    setPlanMode(Boolean(argument) || collaborationMode !== "plan");
    if (argument) await sendPrompt(argument);
  }],
  ["review", "审查未提交改动，或指定 --base 分支", argument => sendPrompt(argument, "review")],
  ["new clear", "新建会话", () => newThread()],
  ["resume agents", "浏览和恢复会话，可附带名称或 ID", argument => {
    if (argument) {
      const matches = threads.filter(thread => thread.id === argument || thread.name === argument);
      if (matches.length === 1) return openThread(matches[0]);
      $("search").value = argument;
      renderThreads();
    }
    $("sidebar").classList.add("open");
    $("search").focus();
  }],
  ["rename", "重命名当前会话", async argument => {
    if (!active) throw new Error("请先打开一个会话");
    const name = argument || window.prompt("会话名称", threads.find(thread => thread.id === active)?.name || "")?.trim();
    if (!name) return;
    const id = active;
    await api("rename", {threadId: id, argument: name});
    const thread = threads.find(thread => thread.id === id);
    if (thread) thread.name = name;
    renderThreads();
  }],
  ["fork", "复制当前会话到新分支", async () => {
    const result = await api("fork", {threadId: active});
    if (!result.thread?.id) throw new Error("CLI 未返回分叉会话");
    threads.unshift(result.thread);
    await openThread(result.thread);
  }],
  ["compact", "压缩当前会话的上下文", async () => {
    await api("compact", {threadId: active});
    notice("已请求压缩上下文");
  }],
  ["undo", "撤回上一轮并恢复原提示", undoLastTurn],
  ["archive", "归档当前会话", () => {
    if (!$("archive").disabled && active) return $("archive").onclick();
    throw new Error("当前会话无法归档");
  }],
  ["delete", "永久删除当前会话及其子会话", () => deleteThread(active)],
  ["stop", "停止当前任务", () => {
    if (!snapshot.turns?.[active]) throw new Error("当前没有可停止的任务");
    return $("stop").onclick();
  }],
  ["steer", "给正在运行的任务发送引导", async argument => {
    if (!argument) {
      $("prompt").value = "/steer ";
      return;
    }
    await sendSteering(argument);
  }],
  ["goal", "查看或设置目标，也可 pause、resume、clear", async argument => {
    if (argument === "clear" && !confirm("清除当前会话目标？")) return;
    const result = await api("goal", {threadId: active, argument});
    const goal = result?.goal;
    showCommandResult("会话目标", goal ? [goal.objective, goal.status].join("\n") :
      argument === "clear" ? "已清除目标" : "当前没有目标");
  }],
  ["status", "查看当前会话状态", () => showCommandResult("会话状态", [
    `会话 ${active || "尚未创建"}`,
    `目录 ${workspace || snapshot.workspace || "默认工作目录"}`,
    `所选模型 ${currentModel()?.displayName || currentModel()?.model || "默认"}`,
    `所选推理强度 ${$("effort").selectedOptions[0]?.text || "继承强度"}`,
    `所选协作模式 ${{plan: "计划", default: "执行"}[collaborationMode] || "继承"}`,
    snapshot.contextUsage?.[active] ? `上下文 ${snapshot.contextUsage[active].tokens} / ${snapshot.contextUsage[active].window} token` : "",
    snapshot.turns?.[active] ? "任务正在运行" : "当前空闲",
    $("outputRate").textContent,
  ].filter(Boolean).join("\n"))],
  ["diff", "查看工作区的 Git 改动", argument => commandReport("diff", "Git 改动", argument)],
  ["usage", "查看账号配额", showQuota],
  ["mcp", "查看 MCP 服务器和工具", argument => commandReport("mcp", "MCP 服务器", argument)],
  ["skills", "查看项目可用的技能", argument => commandReport("skills", "技能", argument)],
  ["apps", "查看连接的应用", argument => commandReport("apps", "应用", argument)],
  ["plugins", "查看可用插件", argument => commandReport("plugins", "插件", argument)],
  ["hooks", "查看项目钩子", argument => commandReport("hooks", "项目钩子", argument)],
  ["experimental", "查看 CLI 实验功能", argument => commandReport("experimental", "实验功能", argument)],
  ["project cd", "为新会话选择项目目录", argument => {
    showProject();
    if (argument) {
      $("path").value = argument;
      return chooseProject(argument);
    }
  }],
  ["pwd cwd", "显示当前项目目录", () => notice(workspace || snapshot.workspace || "默认工作目录")],
  ["config", "打开设置", () => $("settings").click()],
  ["permissions", "查看当前沙箱和审批策略", () => showCommandResult("权限", [
    "沙箱 workspace-write",
    "审批 on-request",
    `审批方式 ${$("approvalsReviewer").value === "auto_review" ? "帮我批准" : "请求批准"}`,
    ...(snapshot.roots || []),
  ].join("\n"))],
  ["mention", "将文件路径加入提示", argument => {
    const path = argument || window.prompt("项目内的文件路径")?.trim();
    if (path) $("prompt").value = `请参考文件 \`${path}\`。 `;
  }],
  ["init", "准备生成 AGENTS.md 的提示", () => {
    $("prompt").value = "请检查当前项目并生成或更新 AGENTS.md，记录项目结构、构建测试命令和工作约定。";
  }],
  ["recap", "准备总结当前会话的提示", () => {
    if (!active) throw new Error("请先打开一个会话");
    $("prompt").value = "请总结当前会话的进展、已做的决定和下一步。";
  }],
  ["copy", "复制最新的 Codex 回复", async () => {
    const entry = [...track.values()].reverse().find(({item}) => item.type === "agentMessage" && item.text);
    if (!entry) throw new Error("当前会话没有可复制的回复");
    if (navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(entry.item.text);
        notice("已复制最新回复");
        return;
      } catch {
        // The browser can deny clipboard writes inside an embedded app.
      }
    }
    showCommandResult("复制回复", entry.item.text);
  }],
  ["export", "将当前会话导出为 Markdown", () => {
    if (!active || loading) throw new Error("请先打开一个会话");
    const transcript = [...track.values()].filter(({item}) => ["userMessage", "agentMessage"].includes(item.type))
      .map(({item, delta}) => `## ${item.type === "userMessage" ? "用户" : "Codex"}\n\n${delta || itemText(item)}`).join("\n\n");
    const url = URL.createObjectURL(new Blob([transcript], {type: "text/markdown;charset=utf-8"}));
    const link = element("a");
    link.href = url;
    link.download = "codex-conversation.md";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }],
  ["logout", "退出当前 ChatGPT 账号", () => {
    if (account && confirm("退出当前 ChatGPT 账号？")) return $("logout").onclick();
  }],
  ["help", "列出斜杠命令", () => showCommandResult("斜杠命令", [...slashCommands, ...cliOnlyCommands].map(command =>
    `${command.name}  ${command.description}`).join("\n"))],
].flatMap(([names, description, run]) => names.split(" ").map(name => ({name: `/${name}`, description, run})));

const cliOnlyCommands = [
  ["ide ide-context app", "需要 IDE 或桌面客户端"],
  ["keymap vim raw statusline title theme pets pet tui", "需要终端界面"],
  ["quit exit daemon rc remote", "需要本地 CLI 生命周期控制"],
  ["setup-default-sandbox", "需要 Windows 沙箱"],
  ["approve memories import feedback", "需要专门的权限或设置界面"],
  ["worktree side btw subagents ps warnings debug-config", "当前 Web 工作台尚无对应界面"],
  ["presets daybreak voice cloud cloud-environment local", "需要相应客户端或运行环境"],
].flatMap(([names, description]) => names.split(" ").map(name => ({name: `/${name}`, description})));

function showCommandResult(title, content, copyPrompt = false) {
  label("commandResultTitle", title);
  label("commandResultBody", content);
  if (copyPrompt) label("copyCommandResult", "复制撤回的提示");
  visible("copyCommandResult", copyPrompt);
  $("commandResult").showModal();
}

async function commandReport(action, title, argument) {
  const result = await api(action, {threadId: active, cwd: workspace, argument});
  showCommandResult(title, typeof result?.text === "string" ? result.text : JSON.stringify(result, null, 2));
}

function quotaWindows(bucket) {
  return [bucket.primary, bucket.secondary].filter(window => Number.isFinite(window?.usedPercent));
}

function windowName(minutes) {
  if (minutes > 0 && minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes > 0 && minutes % 60 === 0) return `${minutes / 60} 小时`;
  return minutes > 0 ? `${minutes} 分钟` : "周期";
}

function renderUsage() {
  const usage = snapshot.contextUsage?.[active];
  const hasContext = usage?.window > 0 && Number.isFinite(usage.tokens);
  const percent = hasContext ? Math.max(0, usage.tokens / usage.window * 100) : 0;
  label("contextLabel", hasContext
    ? `上下文 ${usage.tokens.toLocaleString()} / ${usage.window.toLocaleString()} · ${percent.toFixed(1)}%`
    : "上下文等待用量上报");
  $("contextValue").value = Math.min(100, percent);
  visible("contextValue", hasContext);
  visible("contextMeter", Boolean(active));
  const bucket = quotaBuckets.get("codex") || quotaBuckets.values().next().value;
  const windows = bucket ? quotaWindows(bucket) : [];
  label("quotaButton", windows.length ? `额度已用 ${windows.map(window =>
    `${windowName(window.windowDurationMins)} ${window.usedPercent}%`).join(" · ")}` :
    quotaRefreshAt ? "额度详情" : "额度加载中");
  visible("quotaButton", Boolean(account));
  visible("usageBar", Boolean(account || active));
}

async function refreshQuota() {
  quotaRefreshAt = Date.now() + 60000;
  const generation = quotaGeneration;
  const result = await api("usage");
  if (generation !== quotaGeneration || !account) return;
  const buckets = Object.values(result.rateLimitsByLimitId || {});
  if (!buckets.length && result.rateLimits) buckets.push(result.rateLimits);
  quotaBuckets = new Map(buckets.map(bucket => [bucket.limitId || "codex", bucket]));
  renderUsage();
}

function resetQuota() {
  quotaGeneration++;
  quotaRefreshAt = 0;
  quotaBuckets.clear();
}

async function showQuota() {
  if (!account) throw new Error("请先登录 ChatGPT");
  if (!quotaBuckets.size) await refreshQuota();
  const blocks = [...quotaBuckets.values()].flatMap(bucket => quotaWindows(bucket).map(window => {
    const reset = Number.isFinite(window.resetsAt) ? ` · ${new Date(window.resetsAt * 1000).toLocaleString()} 重置` : "";
    return `${bucket.limitName || bucket.limitId || "Codex"} · ${windowName(window.windowDurationMins)} · 已用 ${window.usedPercent}%${reset}`;
  }));
  showCommandResult("账号额度", blocks.join("\n") || "当前账号暂无额度数据");
}

async function api(action, data = {}) {
  const response = await fetch("api", {
    method: "POST",
    headers: {"Content-Type": "application/json", "X-Codex-Workbench": "1"},
    body: JSON.stringify({action, ...data}),
    cache: "no-store",
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || `应用请求失败（${response.status}）`);
  return value;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notice(message = "") {
  label("notice", message);
  visible("notice", Boolean(message));
}

function displayWorkspace() {
  const name = !workspace || workspace === snapshot.workspace ? "默认工作目录" : basename(workspace);
  label("workspaceName", name);
  $("workspace").title = workspace || "选择项目目录";
  $("workspace").disabled = Boolean(active) || sending;
}

function renderThreads() {
  const query = $("search").value.toLowerCase().trim();
  const groups = new Map();
  for (const thread of threads) {
    if (query && !`${title(thread)} ${thread.cwd}`.toLowerCase().includes(query)) continue;
    if (!groups.has(thread.cwd)) groups.set(thread.cwd, []);
    groups.get(thread.cwd).push(thread);
  }
  const nav = $("threads");
  nav.replaceChildren();
  if (!groups.size) {
    nav.append(element("p", query ? "没有匹配的会话" : "项目会话会显示在这里。", "empty-list"));
  }
  for (const [path, list] of groups) {
    const group = element("button", "", "group");
    group.title = `在 ${path} 新建会话`;
    group.disabled = sending || reverting || commandPending;
    group.append(element("span", "", "folder"), element("span", path === snapshot.workspace ? "默认工作目录" : basename(path)));
    group.onclick = () => newThread(path);
    nav.append(group);
    for (const thread of list) {
      const row = element("div", "", "thread-row");
      const button = element("button", "", `thread${thread.id === active ? " active" : ""}`);
      button.title = title(thread);
      button.disabled = sending || reverting || commandPending;
      button.append(element("span", title(thread)));
      if (snapshot.turns?.[thread.id]) button.append(element("span", "", "status-dot ready"));
      button.onclick = () => openThread(thread);
      const remove = element("button", "删除", "thread-delete");
      remove.type = "button";
      remove.title = `删除会话「${title(thread)}」`;
      remove.setAttribute("aria-label", remove.title);
      remove.disabled = commandPending || !canDeleteThread(thread.id);
      remove.onclick = () => requestThreadDeletion(thread.id);
      row.append(button, remove);
      nav.append(row);
    }
  }
  visible("more", Boolean(cursor));
}

async function listThreads(append = false) {
  const result = await api("threads", {cursor: append ? cursor : ""});
  const merged = new Map((append ? threads : []).map(thread => [thread.id, thread]));
  for (const thread of result.data || []) merged.set(thread.id, thread);
  if (active && !merged.has(active)) {
    const current = threads.find(thread => thread.id === active);
    if (current) merged.set(active, current);
  }
  threads = [...merged.values()];
  cursor = result.nextCursor || "";
  renderThreads();
}

function itemText(item) {
  if (item.type === "userMessage") {
    return (item.content || []).filter(input => input.type === "text").map(input => input.text).join("\n");
  }
  return item.text || "";
}

function renderThread() {
  const pane = $("conversation");
  const scroll = $("scroll");
  const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
  const opened = new Set([...pane.querySelectorAll("details[open]")].map(node => node.dataset.id));
  pane.replaceChildren();
  visible("welcome", !active);
  visible("conversation", Boolean(active));
  visible("archive", Boolean(active));
  for (const [id, entry] of track) {
    const {item} = entry;
    if (item.type === "userMessage" || item.type === "agentMessage") {
      const text = entry.delta || itemText(item);
      if (!text) continue;
      const node = element("div", "", item.type === "userMessage" ? "message user" : "message agent");
      renderContent(node, text, entry);
      pane.append(node);
      continue;
    }
    let summary;
    let detail;
    switch (item.type) {
      case "commandExecution":
        summary = `${item.status === "inProgress" ? "正在运行" : "命令"} · ${item.command || ""}`;
        detail = item.aggregatedOutput || (item.exitCode == null ? "" : `退出码 ${item.exitCode}`);
        break;
      case "fileChange":
        summary = `文件改动 · ${(item.changes || []).map(value => value.path).join("、")}`;
        detail = (item.changes || []).map(value => value.diff).filter(Boolean).join("\n");
        break;
      case "enteredReviewMode":
        summary = "开始代码审查";
        detail = item.review;
        break;
      case "exitedReviewMode":
        summary = "代码审查结果";
        detail = item.review;
        break;
      case "contextCompaction":
        summary = entry.finished ? "上下文已压缩" : "正在压缩上下文";
        break;
      case "diff":
        summary = "查看本轮差异";
        detail = item.text;
        break;
      case "plan":
        summary = "拟定方案";
        detail = entry.delta || item.text;
        break;
      case "planProgress":
        summary = "任务进度";
        detail = item.text;
        break;
      case "failed":
        pane.append(element("div", item.text, "notice"));
        continue;
      default:
        continue;
    }
    const node = element("details", "", "activity");
    node.dataset.id = id;
    node.open = opened.has(id) || item.type === "plan" && entry.turnId === latestTurn?.id;
    node.append(element("summary", summary));
    if (detail && item.type === "plan") {
      const plan = element("div");
      renderContent(plan, detail, entry);
      node.append(plan);
    } else if (detail) node.append(element("pre", detail));
    pane.append(node);
  }
  if (loading || sending || snapshot.turns?.[active]) {
    pane.append(element("p", loading ? "正在读取会话…" : "Codex 正在处理…", "muted"));
  }
  if (atBottom || sending) scroll.scrollTop = scroll.scrollHeight;
}

function fillHistory(thread) {
  track.clear();
  latestTurn = null;
  for (const turn of thread.turns || []) {
    latestTurn = turn;
    for (const item of turn.items || []) {
      const finished = turn.status !== "inProgress" || !["agentMessage", "plan"].includes(item.type);
      track.set(item.id, {item, finished, turnId: turn.id});
    }
    if (turn.status === "failed") {
      track.set(`error:${turn.id}`, {item: {type: "failed", text: turn.error?.message || "任务执行失败"}});
    }
  }
}

function applyEvent(evt) {
  const p = evt.params || {};
  if (!active || p.threadId !== active) return false;
  switch (evt.method) {
    case "item/started":
      if (!track.has(p.item.id)) track.set(p.item.id, {item: p.item, turnId: p.turnId});
      break;
    case "item/completed":
      track.set(p.item.id, {item: p.item, finished: true, turnId: p.turnId});
      break;
    case "item/agentMessage/delta":
    case "item/plan/delta": {
      const type = evt.method === "item/plan/delta" ? "plan" : "agentMessage";
      const entry = track.get(p.itemId) || {item: {type}, turnId: p.turnId};
      if (entry.finished) return false;
      entry.delta = (entry.delta || "") + p.delta;
      track.set(p.itemId, entry);
      break;
    }
    case "turn/diff/updated":
      track.set(`diff:${p.turnId}`, {item: {type: "diff", text: p.diff}});
      break;
    case "turn/plan/updated":
      track.set(`plan:${p.turnId}`, {item: {
        type: "planProgress", text: [p.explanation, ...(p.plan || []).map(step => `[${step.status}] ${step.step}`)].filter(Boolean).join("\n"),
      }});
      break;
    case "turn/completed":
      latestTurn = p.turn;
      if (p.turn.status === "failed") {
        track.set(`error:${p.turn.id}`, {item: {type: "failed", text: p.turn.error?.message || "任务执行失败"}});
      }
      break;
    case "turn/started":
      latestTurn = p.turn;
      break;
    default:
      return false;
  }
  return true;
}

function draftKey(threadId = active, path = workspace) {
  return threadId ? `thread:${threadId}` : `new:${path || snapshot.workspace || ""}`;
}

function selectedThreadChoice() {
  return {model: $("model").value, effort: $("effort").value, approvalsReviewer: $("approvalsReviewer").value};
}

function saveThreadChoice(key = draftKey(), choice = {...selectedThreadChoice(), pending: true}) {
  modelChoices.set(key, choice);
  try {
    localStorage.setItem(`codex-workbench:model:${key}`, JSON.stringify(choice));
  } catch {
    // Retain the choice in this page when browser storage is unavailable.
  }
}

function readThreadChoice(key = draftKey()) {
  if (modelChoices.has(key)) return modelChoices.get(key);
  try {
    const choice = JSON.parse(localStorage.getItem(`codex-workbench:model:${key}`));
    if (typeof choice?.model === "string" && typeof choice.effort === "string") return choice;
  } catch {
    // Ignore unavailable storage or invalid saved data.
  }
  return {model: "", effort: "", approvalsReviewer: "user"};
}

function restoreThreadChoice() {
  const choice = readThreadChoice();
  const select = $("model");
  for (const option of Array.from(select.options)) {
    if (option.dataset.historical) option.remove();
  }
  if (choice.model && !models.some(model => model.model === choice.model)) {
    const option = new Option(`${choice.model}（历史）`, choice.model);
    option.dataset.historical = "true";
    select.add(option);
  }
  select.value = choice.model;
  renderEfforts(choice.effort, true);
  $("approvalsReviewer").value = choice.approvalsReviewer === "auto_review" ? "auto_review" : "user";
}

function restoreHistorySettings(settings) {
  const choice = readThreadChoice();
  if (!settings || choice.pending) return;
  saveThreadChoice(draftKey(), {
    model: settings.model || choice.model,
    effort: settings.effort || choice.effort,
    approvalsReviewer: settings.approvalsReviewer || choice.approvalsReviewer || "user",
  });
  restoreThreadChoice();
}

function switchDraft(threadId, path) {
  const previous = draftKey();
  const next = draftKey(threadId, path);
  if (previous !== next) {
    const prompt = $("prompt");
    if (prompt.value) drafts.set(previous, prompt.value);
    else drafts.delete(previous);
    prompt.value = drafts.get(next) || "";
    commandIndex = 0;
    commandsDismissed = false;
    $("commands").scrollTop = 0;
  }
  active = threadId;
  workspace = path;
  if (previous !== next) restoreThreadChoice();
}

async function openThread(thread) {
  const request = ++selection;
  switchDraft(thread.id, thread.cwd);
  track = new Map();
  latestTurn = null;
  pending = [];
  loading = true;
  notice();
  $("sidebar").classList.remove("open");
  renderThreads();
  displayWorkspace();
  renderThread();
  renderCommands();
  renderApproval();
  try {
    const history = await api("read", {threadId: active});
    if (selection !== request) return;
    fillHistory(history.thread);
    restoreHistorySettings(history.settings);
    for (const evt of pending) applyEvent(evt);
  } catch (error) {
    if (selection === request) notice(error.message);
  } finally {
    if (selection === request) {
      loading = false;
      pending = [];
      renderThread();
      renderComposer();
      $("scroll").scrollTop = $("scroll").scrollHeight;
    }
  }
}

function newThread(path = workspace) {
  selection++;
  switchDraft("", path);
  track = new Map();
  latestTurn = null;
  pending = [];
  loading = false;
  notice();
  $("sidebar").classList.remove("open");
  displayWorkspace();
  renderThreads();
  renderThread();
  renderCommands();
  renderApproval();
  $("prompt").focus();
}

function canDeleteThread(id) {
  return Boolean(id && snapshot.ready && account && !loading && !sending && !reverting &&
    !snapshot.turns?.[id] && !(steering && active === id) && snapshot.runtime?.phase !== "waiting");
}

async function deleteThread(id) {
  if (!canDeleteThread(id)) throw new Error("请在会话空闲时删除");
  const thread = threads.find(thread => thread.id === id);
  const name = thread ? `「${title(thread)}」` : "当前会话";
  if (!confirm(`永久删除${name}及其子会话？此操作无法撤销，项目文件会保留。`)) return;
  await api("delete", {threadId: id});
  const key = draftKey(id);
  drafts.delete(key);
  modelChoices.delete(key);
  try {
    localStorage.removeItem(`codex-workbench:model:${key}`);
  } catch {
    // Browser storage may be unavailable.
  }
  threads = threads.filter(thread => thread.id !== id);
  if (active === id) {
    $("prompt").value = "";
    newThread();
  }
  await listThreads().catch(error => notice(`会话已删除，刷新列表失败：${error.message}`));
}

async function requestThreadDeletion(id) {
  if (commandPending || !canDeleteThread(id)) return;
  commandPending = true;
  renderThreads();
  renderComposer();
  try {
    await deleteThread(id);
  } catch (error) {
    notice(error.message);
  } finally {
    commandPending = false;
    renderThreads();
    renderComposer();
  }
}

function canUndo() {
  if (!active || !canSendPrompt() || steering || reverting || !latestTurn?.id || latestTurn.status === "inProgress") return false;
  const firstUser = [...track.values()].find(entry => entry.turnId === latestTurn.id && entry.item.type === "userMessage");
  return Boolean(firstUser && itemText(firstUser.item).trim());
}

async function undoLastTurn() {
  if (!canUndo()) throw new Error("当前没有可撤回的轮次，请确认最近一轮含有文字提示且任务已结束");
  if (!confirm("撤回上一轮的提示、回复和工具记录？工作区文件会保留现状。")) return;
  const threadId = active;
  const turnId = latestTurn.id;
  const cwd = workspace;
  reverting = true;
  renderThreads();
  renderComposer();
  try {
    const result = await api("undo", {threadId, turnId});
    if (active === threadId) {
      await openThread({id: threadId, cwd});
      if (active === threadId) {
        if (!$("prompt").value) {
          $("prompt").value = result.prompt;
          $("prompt").oninput();
          $("prompt").focus();
        } else {
          showCommandResult("撤回的提示", result.prompt, true);
        }
      }
    }
    await listThreads().catch(error => notice(error.message));
  } finally {
    reverting = false;
    renderThreads();
    renderComposer();
  }
}

function renderComposer() {
  const busy = Boolean(snapshot.turns?.[active]);
  const prompt = $("prompt").value;
  const command = selectedCommand(prompt);
  $("send").disabled = sending || steering || reverting || commandPending ||
    (!command && (!(busy ? canSteer() : canSendPrompt()) || !prompt.trim()));
  $("send").classList.toggle("steer-send", busy && !command);
  const buttonLabel = busy && !command ? "发送引导" : command ? "执行命令" : "发送";
  label("sendLabel", busy && !command ? "发送引导" : "↑");
  $("send").title = buttonLabel;
  $("send").setAttribute("aria-label", buttonLabel);
  label("composerKeys", busy ? "Enter 发送引导 · Shift + Enter 换行" : "Enter 发送 · Shift + Enter 换行");
  $("planMode").setAttribute("aria-pressed", String(collaborationMode === "plan"));
  $("planMode").disabled = !currentModel() || !canSendPrompt() || commandPending;
  $("model").disabled = sending || loading;
  $("effort").disabled = sending || loading || $("effort").options.length <= 1;
  $("approvalsReviewer").disabled = sending || loading;
  const planReady = latestTurn?.status === "completed" && [...track.values()].some(entry =>
    entry.turnId === latestTurn.id && entry.item.type === "plan" && entry.finished && entry.item.text?.trim());
  visible("planApproval", Boolean(planReady && !busy && !loading));
  $("approvePlan").disabled = !planReady || !canSendPrompt() || commandPending || !currentModel();
  $("new").disabled = sending || reverting || commandPending;
  $("addProject").disabled = sending || reverting || commandPending;
  $("archive").disabled = loading || sending || reverting || commandPending || busy;
  visible("deleteThread", Boolean(active));
  $("deleteThread").disabled = commandPending || !canDeleteThread(active);
  visible("undo", Boolean(active));
  $("undo").disabled = commandPending || !canUndo();
  visible("stop", busy);
  const rate = snapshot.outputRates?.[active];
  const showRate = !sending && Number.isFinite(rate);
  label("outputRate", showRate ? `本轮平均输出 ${rate.toFixed(1)} token/s` : "");
  visible("outputRate", showRate);
  renderUsage();
}

function canSendPrompt() {
  return snapshot.ready && account && !loading && !sending && !reverting && !snapshot.turns?.[active] &&
    snapshot.runtime?.phase !== "waiting";
}

function canSteer() {
  return snapshot.ready && account && !loading && !sending && !steering && !reverting && Boolean(snapshot.turns?.[active]);
}

function setPlanMode(enabled) {
  if (!currentModel() || !canSendPrompt()) throw new Error("请选择模型并等待当前任务结束");
  collaborationMode = enabled ? "plan" : "default";
  notice(enabled ? "计划模式已开启" : "已切换到执行模式");
  renderComposer();
}

async function sendSteering(prompt) {
  if (!canSteer() || !prompt.trim()) throw new Error("请在任务运行时输入引导内容");
  const threadId = active;
  const draft = $("prompt").value;
  steering = true;
  renderComposer();
  try {
    await api("steer", {threadId, turnId: snapshot.turns[threadId], argument: prompt});
    if (draft === prompt && active !== threadId && drafts.get(draftKey(threadId)) === draft) {
      drafts.delete(draftKey(threadId));
    }
    if (active === threadId) {
      if (draft === prompt && $("prompt").value === draft) $("prompt").value = "";
      notice("已发送引导");
    }
  } finally {
    steering = false;
    renderComposer();
  }
}

function currentModel() {
  const name = $("model").value;
  return name ? models.find(model => model.model === name) : models.find(model => model.isDefault);
}

function fastTier() {
  const model = currentModel();
  return model?.serviceTiers?.find(tier => ["fast", "priority"].includes(tier.id) ||
    tier.name?.toLowerCase() === "fast")?.id;
}

function renderEfforts(selected = $("effort").value, historical = false) {
  const select = $("effort");
  const model = currentModel();
  select.replaceChildren(new Option("继承强度", ""));
  for (const {reasoningEffort, description} of model?.supportedReasoningEfforts || []) {
    const name = effortLabels[reasoningEffort] || reasoningEffort;
    const suffix = reasoningEffort === model.defaultReasoningEffort ? "（模型默认）" : "";
    const option = new Option(name + suffix, reasoningEffort);
    if (description) option.title = description;
    select.add(option);
  }
  if (historical && selected && ![...select.options].some(option => option.value === selected)) {
    select.add(new Option(`${effortLabels[selected] || selected}（历史）`, selected));
  }
  if ([...select.options].some(option => option.value === selected)) select.value = selected;
  select.disabled = select.options.length === 1;
}

function commandParts(prompt) {
  if (/[\r\n]/.test(prompt)) return null;
  const match = prompt.match(/^[ \t]*(\/[a-z-]*)(?:[ \t]+(.*))?$/i);
  return match && {name: match[1].toLowerCase(), argument: match[2]?.trim() || ""};
}

function matchingCommands(prompt) {
  const parts = commandParts(prompt);
  if (!parts) return [];
  const catalog = [...slashCommands, ...cliOnlyCommands];
  const exact = catalog.find(command => command.name === parts.name);
  if (parts.argument) return exact ? [exact] : [];
  const prefixes = catalog.filter(command => command !== exact && command.name.startsWith(parts.name));
  return exact ? [exact, ...prefixes] : prefixes;
}

function selectedCommand(prompt) {
  const parts = commandParts(prompt);
  if (!parts) return;
  const matching = matchingCommands(prompt);
  if (commandsDismissed) return matching.find(command => command.name === parts.name);
  return matching[commandIndex];
}

function renderCommands(scroll = false) {
  const menu = $("commands");
  const matching = commandsDismissed ? [] : matchingCommands($("prompt").value);
  const previousScroll = menu.scrollTop;
  menu.replaceChildren(...matching.map((command, index) => {
    const button = element("button", "", index === commandIndex ? "active" : "");
    button.type = "button";
    if (index === commandIndex) button.setAttribute("aria-current", "true");
    if (!command.run) button.classList.add("command-unavailable");
    button.append(element("code", command.name), element("span", command.description));
    button.onclick = () => runCommand(command);
    return button;
  }));
  visible("commands", matching.length > 0);
  menu.scrollTop = previousScroll;
  if (scroll) menu.children[commandIndex]?.scrollIntoView({block: "nearest"});
  renderComposer();
}

async function runCommand(command) {
  if (sending || commandPending) return;
  const draft = $("prompt").value;
  const argument = commandParts(draft)?.argument || "";
  if (!command.run) {
    notice(`${command.name} · ${command.description}`);
    return;
  }
  $("prompt").value = "";
  $("prompt").focus();
  notice();
  commandIndex = 0;
  commandsDismissed = false;
  commandPending = true;
  renderThreads();
  try {
    const result = command.run(argument);
    renderCommands();
    await result;
  } catch (error) {
    if (!$("prompt").value) $("prompt").value = draft;
    notice(error.message);
  } finally {
    commandPending = false;
    renderThreads();
    renderCommands();
  }
}

function renderApproval() {
  const requests = (snapshot.requests || []).filter(request => request.params?.threadId === active);
  const key = JSON.stringify(requests.map(request => request.id));
  if (key === approvalKey) return;
  approvalKey = key;
  const pane = $("approval");
  pane.replaceChildren();
  visible("approval", Boolean(requests.length));
  for (const request of requests) {
    const p = request.params;
    const command = request.method === "item/commandExecution/requestApproval";
    const text = [p.reason, p.command, p.cwd, p.grantRoot].filter(Boolean).join("\n");
    pane.append(element("strong", command ? "允许执行此命令？" : "允许此次文件改动？"));
    if (text) pane.append(element("pre", text));
    const buttons = element("div", "", "setting-actions");
    for (const [decision, name, style] of [["decline", "拒绝", "secondary"], ["accept", "批准此操作", "primary"]]) {
      const button = element("button", name, style);
      button.onclick = async () => {
        button.disabled = true;
        try {
          await api("decision", {id: request.id, decision});
          snapshot.requests = snapshot.requests.filter(value => value.id !== request.id);
          renderApproval();
        } catch (error) {
          notice(error.message);
          button.disabled = false;
        }
      };
      buttons.append(button);
    }
    pane.append(buttons);
  }
}

function renderSettings() {
  const runtime = snapshot.runtime || {};
  const phase = {
    downloading: "正在从官方 npm 仓库下载 Codex CLI…",
    verifying: "正在验证 Codex CLI…",
    waiting: "等待正在进行的任务或授权结束，然后切换 CLI。",
  }[runtime.phase];
  const current = runtime.current === "local" ? "本机开发版" : runtime.current ? `v${runtime.current}` : "";
  label("version", current);
  label("runtimeLabel", phase || (snapshot.ready ? "Codex CLI 已连接" : runtime.error ? "CLI 未就绪 · 设置中可重试" : "正在连接 Codex CLI"));
  label("runtimeInfo", phase || [current && `当前版本 ${current}`, runtime.latest && `官方稳定版 v${runtime.latest}`, runtime.previous && `可回退到 v${runtime.previous}`].filter(Boolean).join(" · ") || "等待安装 CLI");
  label("runtimeError", [runtime.error, runtime.checkError].filter(Boolean).join("\n"));
  label("accountLabel", account ? "已登录" : snapshot.ready ? "登录 ChatGPT" : "CLI 未就绪");
  label("accountInfo", account ? [account.email || "已登录", account.planType].filter(Boolean).join(" · ") : snapshot.ready ? "尚未登录" : "CLI 就绪后可以登录账号。");
  document.querySelector(".account .status-dot").classList.toggle("ready", Boolean(account));
  document.querySelector(".hint .status-dot").classList.toggle("ready", Boolean(snapshot.ready));
  visible("login", snapshot.ready && !account && !login);
  visible("loginDetails", Boolean(login));
  visible("cancelLogin", Boolean(login));
  visible("logout", Boolean(account));
  if (login) {
    label("loginCode", login.userCode);
    $("loginLink").removeAttribute("href");
    if (login.verificationUrl?.startsWith("https://auth.openai.com/")) $("loginLink").href = login.verificationUrl;
  }
  $("check").disabled = Boolean(runtime.phase) || runtime.current === "local";
  visible("install", snapshot.ready && !runtime.phase && runtime.latest && runtime.latest !== runtime.current && runtime.current !== "local");
  visible("retry", !snapshot.ready && !runtime.phase && runtime.current !== "local");
  visible("rollback", !runtime.phase && Boolean(runtime.previous));
}

async function refreshAccount() {
  const result = await api("account");
  account = result.account;
  const select = $("model");
  models = account ? (await api("models")).data || [] : [];
  select.replaceChildren(new Option("默认模型", ""));
  for (const model of models) select.add(new Option(model.displayName || model.model, model.model));
  restoreThreadChoice();
}

async function sync() {
  try {
    const previousTurns = JSON.stringify(snapshot.turns || {});
    const wasReady = snapshot.ready;
    const state = await api("state", {seq, epoch});
    const changed = state.epoch !== epoch;
    const accountChanged = state.events?.some(event => event.method === "account/updated" || event.method === "account/login/completed");
    snapshot = state;
    seq = state.seq || 0;
    epoch = state.epoch;
    login = state.login || null;
    if (!state.ready) {
      if (account) resetQuota();
      account = null;
    }
    if (state.ready && (!wasReady || changed || accountChanged)) {
      resetQuota();
      await refreshAccount().catch(error => notice(error.message));
      await listThreads().catch(error => notice(error.message));
    }
    if (state.ready && active && (changed || state.reset) && !loading && !sending && !reverting) {
      const thread = threads.find(value => value.id === active);
      if (thread) await openThread(thread);
    }
    const loginFailure = (state.events || []).findLast(event => event.method === "account/login/completed" && !event.params?.success);
    if (loginFailure) label("settingsError", loginFailure.params?.error || "授权未完成");
    let render = false;
    let refreshList = false;
    let reloadHistory = false;
    for (const evt of state.events || []) {
      if (evt.method === "turn/completed" || evt.method === "thread/reverted") refreshList = true;
      if (evt.method === "thread/reverted" && evt.params?.threadId === active && !reverting) reloadHistory = true;
      if (account && evt.method === "account/rateLimits/updated" && evt.params?.rateLimits) {
        quotaGeneration++;
        const bucket = evt.params.rateLimits;
        const id = bucket.limitId || "codex";
        quotaBuckets.set(id, {...quotaBuckets.get(id), ...bucket});
      }
      if (loading || sending) pending.push(evt);
      else if (applyEvent(evt)) render = true;
    }
    if (reloadHistory && !sending) await openThread({id: active, cwd: workspace});
    if (refreshList) await listThreads().catch(error => notice(error.message));
    if (previousTurns !== JSON.stringify(state.turns || {})) {
      renderThreads();
      render = true;
    }
    if (render) renderThread();
    displayWorkspace();
    renderSettings();
    renderApproval();
    renderComposer();
    if (state.ready && account && Date.now() >= quotaRefreshAt) {
      refreshQuota().catch(() => {});
    }
  } catch (error) {
    notice(error.message);
  } finally {
    setTimeout(sync, Object.keys(snapshot.turns || {}).length || login || snapshot.runtime?.phase ? 550 : 1800);
  }
}

$("composer").onsubmit = event => {
  event.preventDefault();
  if ($("send").disabled) return;
  const prompt = $("prompt").value;
  const command = selectedCommand(prompt);
  if (command) {
    runCommand(command);
    return;
  }
  if (snapshot.turns?.[active]) return sendSteering(prompt).catch(error => notice(error.message));
  return sendPrompt(prompt);
};

async function sendPrompt(prompt, action = "send", mode = collaborationMode, turnId = "") {
  if (!canSendPrompt() || (action === "send" && !prompt.trim())) {
    if (action !== "send" || commandPending) throw new Error("当前无法开始任务");
    return;
  }
  sending = true;
  pending = [];
  notice();
  renderThreads();
  renderComposer();
  try {
    const modelChoice = selectedThreadChoice();
    const {effort, approvalsReviewer} = modelChoice;
    const serviceTier = fastMode ? fastTier() || "default" : fastMode === false ? "default" : "";
    const model = modelChoice.model || (effort || mode || fastMode ? currentModel()?.model || "" : "");
    const result = await api(action, {
      threadId: active, turnId, cwd: workspace, prompt, model, effort, serviceTier, mode, argument: prompt,
      approvalsReviewer,
    });
    if (!active) {
      track.clear();
      drafts.delete(draftKey());
      active = result.threadId;
      workspace ||= snapshot.workspace;
      threads.unshift({id: active, preview: action === "review" ? "代码审查" : prompt, cwd: workspace});
    }
    saveThreadChoice(draftKey(), modelChoice);
    if (action !== "approvePlan" && $("prompt").value === prompt) $("prompt").value = "";
    const turn = result.turn?.turn;
    if (turn) latestTurn = turn;
    for (const item of turn?.items || []) {
      if (!track.has(item.id)) track.set(item.id, {item, turnId: turn.id});
    }
    for (const evt of pending) applyEvent(evt);
    if (turn?.status === "inProgress" && !pending.some(evt => evt.method === "turn/completed" && evt.params.turn.id === turn.id)) {
      snapshot.turns ||= {};
      snapshot.turns[active] = turn.id;
    }
    return true;
  } catch (error) {
    if (commandPending) throw error;
    notice(error.message);
  } finally {
    pending = [];
    sending = false;
    displayWorkspace();
    renderThreads();
    renderThread();
    renderComposer();
    renderApproval();
    $("scroll").scrollTop = $("scroll").scrollHeight;
  }
}

$("planMode").onclick = () => {
  try {
    setPlanMode(collaborationMode !== "plan");
  } catch (error) {
    notice(error.message);
  }
};
async function approveCurrentPlan() {
  if ($("approvePlan").disabled) return;
  if (await sendPrompt("", "approvePlan", "default", latestTurn.id)) {
    collaborationMode = "default";
    renderComposer();
  }
}
$("approvePlan").onclick = approveCurrentPlan;
$("undo").onclick = () => undoLastTurn().catch(error => notice(error.message));
$("copyCommandResult").onclick = async () => {
  const body = $("commandResultBody");
  try {
    await navigator.clipboard.writeText(body.textContent);
    label("copyCommandResult", "已复制");
  } catch {
    const range = document.createRange();
    range.selectNodeContents(body);
    const selected = window.getSelection();
    selected.removeAllRanges();
    selected.addRange(range);
  }
};
$("quotaButton").onclick = () => showQuota().catch(error => notice(error.message));
$("model").onchange = () => {
  renderEfforts();
  saveThreadChoice();
};
$("effort").onchange = () => saveThreadChoice();
$("approvalsReviewer").onchange = () => saveThreadChoice();
$("prompt").oninput = () => {
  commandIndex = 0;
  commandsDismissed = false;
  renderCommands();
};
$("prompt").onkeydown = event => {
  if (event.isComposing) return;
  const count = commandsDismissed ? 0 : matchingCommands($("prompt").value).length;
  if (count && event.key === "Escape") {
    event.preventDefault();
    commandsDismissed = true;
    renderCommands();
  } else if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    commandIndex = (commandIndex + step + count) % count;
    renderCommands(true);
  } else if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
};
$("stop").onclick = () => api("interrupt", {threadId: active}).catch(error => notice(error.message));
$("deleteThread").onclick = () => requestThreadDeletion(active);
$("archive").onclick = async () => {
  if (!confirm("归档当前会话？")) return;
  try {
    await api("archive", {threadId: active});
    newThread();
    await listThreads();
  } catch (error) {
    notice(error.message);
  }
};
$("new").onclick = () => newThread();
$("more").onclick = () => listThreads(true).catch(error => notice(error.message));
$("search").oninput = renderThreads;
$("toggleSidebar").onclick = () => $("sidebar").classList.toggle("open");
const suggestions = [...document.querySelectorAll("[data-prompt]")];
for (const button of suggestions) {
  button.onclick = () => {
    $("prompt").value = button.dataset.prompt;
    $("prompt").focus();
    $("prompt").oninput();
  };
}
document.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.isComposing || event.repeat || !event.altKey ||
      event.ctrlKey || event.metaKey || event.shiftKey || active || document.querySelector("dialog[open]")) return;
  const suggestion = suggestions.find(button =>
    event.code === `Digit${button.dataset.shortcut}` || event.key === button.dataset.shortcut);
  if (!suggestion || commandPending || !canSendPrompt()) return;
  event.preventDefault();
  sendPrompt(suggestion.dataset.prompt);
});

let directoryRequest = 0;
let projectSelectionPending = false;
let fileBrowserRequest = 0;

async function openFileFolder(path) {
  const browser = $("fileBrowser");
  const list = $("fileBrowserList");
  const parent = $("fileBrowserParent");
  const request = ++fileBrowserRequest;
  parent.disabled = true;
  label("fileBrowserPath", "正在读取目录…");
  label("fileBrowserError", "");
  list.replaceChildren();
  if (!browser.open) browser.showModal();
  try {
    const result = await api("browseFiles", {path});
    if (request !== fileBrowserRequest || !browser.open) return;
    label("fileBrowserPath", result.path);
    parent.disabled = !result.parent;
    parent.onclick = () => openFileFolder(result.parent);
    let selected;
    for (const entry of result.entries) {
      const row = element("li");
      if (entry.directory) {
        const button = element("button", `${entry.name}/`);
        button.type = "button";
        button.onclick = () => openFileFolder(entry.path);
        row.append(button);
      } else {
        const link = element("a", entry.name, entry.selected ? "selected" : "");
        link.href = `download?${new URLSearchParams({path: entry.path})}`;
        link.download = entry.name;
        if (entry.selected) {
          link.setAttribute("aria-current", "true");
          selected = link;
        }
        row.append(link);
      }
      list.append(row);
    }
    if (!result.entries.length) list.append(element("li", "此文件夹为空", "muted"));
    if (!result.found) label("fileBrowserError", "此文件夹中找不到链接指定的文件");
    selected?.scrollIntoView({block: "nearest"});
  } catch (error) {
    if (request !== fileBrowserRequest || !browser.open) return;
    label("fileBrowserPath", "");
    label("fileBrowserError", error.message);
  }
}

$("conversation").addEventListener("click", event => {
  const link = event.target.closest("a[data-nas-path]");
  if (!link) return;
  event.preventDefault();
  let path = link.dataset.nasPath;
  try {
    path = decodeURIComponent(path);
  } catch {
    // A literal percent sign can be part of a NAS filename.
  }
  openFileFolder(path);
});

function renderDirectories(entries, message = "没有子目录") {
  const list = $("directoryList");
  list.replaceChildren(...entries.map(({name, path}) => {
    const row = element("li");
    const button = element("button", name);
    button.type = "button";
    button.onclick = () => browseDirectory(path);
    row.append(button);
    return row;
  }));
  if (!entries.length) list.append(element("li", message, "muted"));
}

function showDirectoryRoots() {
  directoryRequest++;
  const roots = [...new Set(snapshot.roots || [])];
  $("directoryParent").disabled = true;
  label("directoryLocation", "");
  renderDirectories(roots.map(path => ({path, name: path === snapshot.workspace ? "默认工作目录" : path})),
    "暂无可浏览目录");
}

async function browseDirectory(path) {
  const request = ++directoryRequest;
  $("directoryParent").disabled = true;
  label("directoryLocation", "正在读取目录…");
  label("pathError", "");
  try {
    const result = await api("browseDirectories", {cwd: path});
    if (request !== directoryRequest || !$("projectDialog").open) return;
    $("path").value = result.path;
    label("directoryLocation", result.path);
    $("directoryParent").disabled = !result.parent;
    $("directoryParent").onclick = () => browseDirectory(result.parent);
    renderDirectories(result.directories);
  } catch (error) {
    if (request !== directoryRequest || !$("projectDialog").open) return;
    showDirectoryRoots();
    label("pathError", error.message);
  }
}

function showProject() {
  $("path").value = workspace === snapshot.workspace ? "" : workspace;
  label("pathError", "");
  $("roots").replaceChildren(...(snapshot.roots || []).map(path => new Option(path, path)));
  $("projectDialog").showModal();
  showDirectoryRoots();
}

async function chooseProject(path) {
  if (projectSelectionPending) return;
  const request = ++directoryRequest;
  projectSelectionPending = true;
  $("openProject").disabled = true;
  $("defaultProject").disabled = true;
  label("pathError", "");
  try {
    const dir = await api("workspace", {cwd: path.trim()});
    if (request !== directoryRequest || !$("projectDialog").open) return;
    $("projectDialog").close();
    newThread(dir);
  } catch (error) {
    if (request === directoryRequest && $("projectDialog").open) label("pathError", error.message);
  } finally {
    projectSelectionPending = false;
    $("openProject").disabled = false;
    $("defaultProject").disabled = false;
  }
}
$("directoryRoots").onclick = showDirectoryRoots;
$("workspace").onclick = $("addProject").onclick = showProject;
$("projectForm").onsubmit = event => {
  event.preventDefault();
  chooseProject($("path").value);
};
$("defaultProject").onclick = () => chooseProject("");

$("account").onclick = $("settings").onclick = () => {
  label("settingsError", "");
  $("settingsDialog").showModal();
  renderSettings();
};
for (const close of document.querySelectorAll("[data-close]")) close.onclick = () => close.closest("dialog").close();
for (const id of ["check", "install", "retry", "rollback", "login", "cancelLogin", "logout"]) {
  $(id).onclick = async () => {
    $(id).disabled = true;
    label("settingsError", "");
    try {
      const result = await api(id, id === "cancelLogin" ? {loginId: login?.loginId} : {});
      if (id === "login" && result) login = result;
      if (id === "cancelLogin") login = null;
      if (id === "logout") {
        account = null;
        resetQuota();
        drafts.clear();
        $("prompt").value = "";
        threads = [];
        cursor = "";
        newThread();
      }
      if (id === "check") snapshot.runtime.latest = result;
      if (["install", "retry", "rollback"].includes(id)) snapshot.runtime.phase = "downloading";
      renderSettings();
      renderComposer();
    } catch (error) {
      label("settingsError", error.message);
    } finally {
      if (id !== "check") $(id).disabled = false;
      else renderSettings();
    }
  };
}

renderThreads();
sync();
