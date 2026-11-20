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
let track = new Map();
let pending = [];
let selection = 0;
let approvalKey = "";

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
    group.disabled = sending;
    group.append(element("span", "", "folder"), element("span", path === snapshot.workspace ? "默认工作目录" : basename(path)));
    group.onclick = () => newThread(path);
    nav.append(group);
    for (const thread of list) {
      const button = element("button", "", `thread${thread.id === active ? " active" : ""}`);
      button.title = title(thread);
      button.disabled = sending;
      button.append(element("span", title(thread)));
      if (snapshot.turns?.[thread.id]) button.append(element("span", "", "status-dot ready"));
      button.onclick = () => openThread(thread);
      nav.append(button);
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

function renderContent(target, text) {
  const parts = text.split(/^```[^\n]*\n|^```[ \t]*$/m);
  for (let index = 0; index < parts.length; index++) {
    if (index % 2) target.append(element("pre", parts[index].trimEnd()));
    else if (parts[index]) target.append(document.createTextNode(parts[index]));
  }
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
      if (item.type === "userMessage") node.textContent = text;
      else renderContent(node, text);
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
      case "diff":
        summary = "查看本轮差异";
        detail = item.text;
        break;
      case "plan":
        summary = "任务计划";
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
    node.open = opened.has(id);
    node.append(element("summary", summary));
    if (detail) node.append(element("pre", detail));
    pane.append(node);
  }
  if (loading || sending || snapshot.turns?.[active]) {
    pane.append(element("p", loading ? "正在读取会话…" : "Codex 正在处理…", "muted"));
  }
  if (atBottom || sending) scroll.scrollTop = scroll.scrollHeight;
}

function fillHistory(thread) {
  track.clear();
  for (const turn of thread.turns || []) {
    for (const item of turn.items || []) {
      const finished = turn.status !== "inProgress" || item.type !== "agentMessage";
      track.set(item.id, {item, finished});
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
      if (!track.has(p.item.id)) track.set(p.item.id, {item: p.item});
      break;
    case "item/completed":
      track.set(p.item.id, {item: p.item, finished: true});
      break;
    case "item/agentMessage/delta": {
      const entry = track.get(p.itemId) || {item: {type: "agentMessage"}};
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
        type: "plan", text: [p.explanation, ...(p.plan || []).map(step => `[${step.status}] ${step.step}`)].filter(Boolean).join("\n"),
      }});
      break;
    case "turn/completed":
      if (p.turn.status === "failed") {
        track.set(`error:${p.turn.id}`, {item: {type: "failed", text: p.turn.error?.message || "任务执行失败"}});
      }
      break;
    case "turn/started":
      break;
    default:
      return false;
  }
  return true;
}

async function openThread(thread) {
  const request = ++selection;
  active = thread.id;
  workspace = thread.cwd;
  track = new Map();
  pending = [];
  loading = true;
  notice();
  $("sidebar").classList.remove("open");
  renderThreads();
  displayWorkspace();
  renderThread();
  renderComposer();
  renderApproval();
  try {
    const history = await api("read", {threadId: active});
    if (selection !== request) return;
    fillHistory(history.thread);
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
  active = "";
  workspace = path;
  track = new Map();
  pending = [];
  loading = false;
  notice();
  $("sidebar").classList.remove("open");
  displayWorkspace();
  renderThreads();
  renderThread();
  renderComposer();
  renderApproval();
  $("prompt").focus();
}

function renderComposer() {
  const busy = Boolean(snapshot.turns?.[active]);
  $("send").disabled = !snapshot.ready || !account || loading || sending || busy ||
    snapshot.runtime?.phase === "waiting" || !$("prompt").value.trim();
  $("new").disabled = sending;
  $("addProject").disabled = sending;
  $("archive").disabled = loading || sending || busy;
  visible("stop", busy);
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
  if (account) {
    const models = await api("models");
    const selected = select.value;
    select.replaceChildren(new Option("默认模型", ""));
    for (const model of models.data || []) select.add(new Option(model.displayName || model.model, model.model));
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
  } else {
    select.replaceChildren(new Option("默认模型", ""));
  }
}

async function sync() {
  try {
    const previousTurns = JSON.stringify(snapshot.turns || {});
    const state = await api("state", {seq, epoch});
    const changed = state.epoch !== epoch;
    const accountChanged = state.events?.some(event => event.method === "account/updated" || event.method === "account/login/completed");
    snapshot = state;
    seq = state.seq || 0;
    epoch = state.epoch;
    login = state.login || null;
    if (!state.ready) account = null;
    if (state.ready && (changed || accountChanged)) {
      await refreshAccount().catch(error => notice(error.message));
      await listThreads().catch(error => notice(error.message));
    }
    if (state.ready && active && (changed || state.reset) && !loading && !sending) {
      const thread = threads.find(value => value.id === active);
      if (thread) await openThread(thread);
    }
    const loginFailure = (state.events || []).findLast(event => event.method === "account/login/completed" && !event.params?.success);
    if (loginFailure) label("settingsError", loginFailure.params?.error || "授权未完成");
    let render = false;
    let refreshList = false;
    for (const evt of state.events || []) {
      if (evt.method === "turn/completed") refreshList = true;
      if (loading || sending) pending.push(evt);
      else if (applyEvent(evt)) render = true;
    }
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
  } catch (error) {
    notice(error.message);
  } finally {
    setTimeout(sync, Object.keys(snapshot.turns || {}).length || login || snapshot.runtime?.phase ? 550 : 1800);
  }
}

$("composer").onsubmit = async event => {
  event.preventDefault();
  if ($("send").disabled) return;
  const prompt = $("prompt").value;
  sending = true;
  pending = [];
  notice();
  renderThreads();
  renderComposer();
  try {
    const result = await api("send", {threadId: active, cwd: workspace, prompt, model: $("model").value});
    if (!active) {
      track.clear();
      active = result.threadId;
      workspace ||= snapshot.workspace;
      threads.unshift({id: active, preview: prompt, cwd: workspace});
    }
    if ($("prompt").value === prompt) $("prompt").value = "";
    for (const item of result.turn?.turn?.items || []) {
      if (!track.has(item.id)) track.set(item.id, {item});
    }
    for (const evt of pending) applyEvent(evt);
    const turn = result.turn?.turn;
    if (turn?.status === "inProgress" && !pending.some(evt => evt.method === "turn/completed" && evt.params.turn.id === turn.id)) {
      snapshot.turns ||= {};
      snapshot.turns[active] = turn.id;
    }
  } catch (error) {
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
};

$("prompt").oninput = renderComposer;
$("prompt").onkeydown = event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
};
$("stop").onclick = () => api("interrupt", {threadId: active}).catch(error => notice(error.message));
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
for (const button of document.querySelectorAll("[data-prompt]")) {
  button.onclick = () => {
    $("prompt").value = button.dataset.prompt;
    $("prompt").focus();
    renderComposer();
  };
}

function showProject() {
  $("path").value = workspace === snapshot.workspace ? "" : workspace;
  label("pathError", "");
  $("roots").replaceChildren(...(snapshot.roots || []).map(path => new Option(path, path)));
  $("projectDialog").showModal();
}

async function chooseProject(path) {
  try {
    const dir = await api("workspace", {cwd: path.trim()});
    $("projectDialog").close();
    newThread(dir);
  } catch (error) {
    label("pathError", error.message);
  }
}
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
