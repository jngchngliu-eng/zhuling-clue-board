(function () {
  "use strict";

  var config = window.CLUE_CLOUD_CONFIG || {};
  var board = window.ClueBoardApp;
  var root = document.getElementById("cloudRoot");
  var library = window.supabase;
  if (!board || !root) return;

  var configured = /^https:\/\/.+\.supabase\.co$/i.test(config.supabaseUrl || "") &&
    /^(sb_publishable_|eyJ)/.test(config.supabasePublishableKey || "");
  if (!configured || !library || typeof library.createClient !== "function") return;

  var client = library.createClient(config.supabaseUrl, config.supabasePublishableKey, {
    auth: { persistSession: true, detectSessionInUrl: true, autoRefreshToken: true }
  });

  var state = {
    session: null,
    user: null,
    projects: [],
    notifications: [],
    requests: [],
    current: null,
    role: null,
    version: 0,
    lock: null,
    hasLock: false,
    publicView: false,
    dashboardOpen: false,
    pendingDocument: null,
    saveTimer: null,
    saving: false,
    saveAgain: false,
    heartbeatTimer: null,
    lockChannel: null,
    notificationChannel: null,
    shareProject: null,
    members: [],
    lastInviteUrl: "",
    busy: false
  };

  board.setCloudAdapter({ saveProject: scheduleSave, onRender: injectTopControls });

  function h(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }

  function formatDate(value) {
    if (!value) return "";
    try { return new Date(value).toLocaleString("zh-CN", { hour12: false }); }
    catch (_) { return String(value); }
  }

  function appBaseUrl() {
    return window.location.origin + window.location.pathname;
  }

  function queryToken(name) {
    return new URLSearchParams(window.location.search).get(name) || "";
  }

  function authRedirectUrl() {
    var url = new URL(appBaseUrl());
    var invite = queryToken("invite");
    if (invite) url.searchParams.set("invite", invite);
    return url.toString();
  }

  function errorText(error) {
    var message = error && error.message ? error.message : String(error || "未知错误");
    var map = {
      login_required: "请先登录。",
      project_access_denied: "你没有访问这个项目的权限。",
      owner_required: "只有项目所有者可以执行此操作。",
      edit_lock_required: "编辑权已经释放或被其他人接管。",
      version_conflict: "云端项目已有更新，本次保存没有覆盖它。",
      public_link_unavailable: "这个公开链接无效或已被关闭。",
      invite_unavailable: "这个编辑邀请已失效或过期。",
      request_not_found: "权限申请不存在。",
      invalid_project_html: "这个 HTML 中没有可导入的线索板数据。",
      project_file_too_large: "项目文件超过 25 MB，无法导入。"
    };
    var key = Object.keys(map).find(function (item) { return message.indexOf(item) >= 0; });
    return key ? map[key] : message;
  }

  async function rpc(name, args) {
    var result = await client.rpc(name, args || {});
    if (result.error) throw result.error;
    return result.data;
  }

  function setRoot(html) { root.innerHTML = html || ""; }

  function screenCard(kicker, title, body, content) {
    return '<section class="cloud-screen"><div class="cloud-auth-card">' +
      '<div class="cloud-kicker">' + h(kicker) + '</div><h1>' + h(title) + '</h1>' +
      '<p class="cloud-lead">' + h(body) + '</p>' + (content || "") + '</div></section>';
  }

  function showAuth(options) {
    var opts = options || {};
    state.dashboardOpen = false;
    var context = opts.context || "登录后，你可以跨设备管理项目，并申请受邀项目的编辑权限。";
    setRoot(screenCard("Cloud workspace", opts.title || "登录线索板", context,
      '<div class="cloud-oauth-list">' +
      '<button class="cloud-oauth-btn" data-cloud-action="oauth-login" data-provider="google" aria-label="使用 Google 登录">' +
      '<span class="cloud-provider-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path fill="#4285F4" d="M21.6 12.23c0-.71-.06-1.4-.2-2.07H12v3.91h5.37a4.59 4.59 0 0 1-1.99 3.01v2.54h3.23c1.89-1.74 2.99-4.3 2.99-7.39Z"/><path fill="#34A853" d="M12 22c2.7 0 4.97-.9 6.62-2.38l-3.23-2.54c-.9.6-2.04.96-3.39.96-2.61 0-4.82-1.76-5.61-4.13H3.05v2.62A10 10 0 0 0 12 22Z"/><path fill="#FBBC05" d="M6.39 13.91A6.02 6.02 0 0 1 6.08 12c0-.66.11-1.3.31-1.91V7.47H3.05A10 10 0 0 0 2 12c0 1.61.38 3.14 1.05 4.53l3.34-2.62Z"/><path fill="#EA4335" d="M12 5.96c1.47 0 2.79.51 3.83 1.5l2.87-2.87A9.64 9.64 0 0 0 12 2a10 10 0 0 0-8.95 5.47l3.34 2.62C7.18 7.72 9.39 5.96 12 5.96Z"/></svg></span>' +
      '<span>使用 Google 登录</span></button>' +
      '<button class="cloud-oauth-btn" data-cloud-action="oauth-login" data-provider="github" aria-label="使用 GitHub 登录">' +
      '<span class="cloud-provider-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2C6.48 2 2 6.58 2 12.23c0 4.52 2.87 8.35 6.84 9.7.5.1.68-.22.68-.49 0-.24-.01-1.05-.02-1.9-2.78.62-3.37-1.21-3.37-1.21-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.62.07-.62 1 .07 1.53 1.05 1.53 1.05.89 1.57 2.34 1.11 2.91.85.09-.67.35-1.11.64-1.37-2.22-.26-4.56-1.14-4.56-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05A9.3 9.3 0 0 1 12 6.94a9.3 9.3 0 0 1 2.5.35c1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.95.68 1.92 0 1.39-.01 2.5-.01 2.84 0 .27.18.59.69.49A10.24 10.24 0 0 0 22 12.23C22 6.58 17.52 2 12 2Z"/></svg></span>' +
      '<span>使用 GitHub 登录</span></button></div>' +
      '<button class="cloud-link-btn cloud-offline-link" data-cloud-action="use-offline">暂时离线使用</button>' +
      '<p class="cloud-note cloud-auth-note">登录仅用于识别项目权限，程序只使用账号的基本资料与邮箱。</p>'
    ));
  }

  function showLoading(text) {
    setRoot(screenCard("Loading", "正在连接", text || "正在读取云端项目……", '<div class="cloud-status">请稍候</div>'));
  }

  function showError(title, error, backAction) {
    setRoot(screenCard("Error", title || "操作没有完成", errorText(error),
      '<div class="cloud-row"><button class="cloud-btn primary" data-cloud-action="' + h(backAction || "dashboard") + '">返回</button>' +
      '<button class="cloud-btn" data-cloud-action="use-offline">离线使用</button></div>'));
  }

  async function oauthLogin(provider) {
    if (provider !== "google" && provider !== "github") return;
    var button = root.querySelector('[data-cloud-action="oauth-login"][data-provider="' + provider + '"]');
    if (button) { button.disabled = true; button.classList.add("loading"); }
    var result = await client.auth.signInWithOAuth({
      provider: provider,
      options: { redirectTo: authRedirectUrl() }
    });
    if (result.error) {
      if (button) { button.disabled = false; button.classList.remove("loading"); }
      board.toast(errorText(result.error));
    }
  }

  async function initialize() {
    try {
      var sessionResult = await client.auth.getSession();
      state.session = sessionResult.data.session || null;
      state.user = state.session ? state.session.user : null;
      client.auth.onAuthStateChange(function (_, session) {
        window.setTimeout(function () {
          state.session = session || null;
          state.user = session ? session.user : null;
          if (state.user) subscribeNotifications();
        }, 0);
      });

      var share = queryToken("share");
      var invite = queryToken("invite");
      if (share) { await openPublicShare(share); return; }
      if (invite) { await handleInvite(invite); return; }
      if (!state.user) { showAuth(); return; }
      subscribeNotifications();
      await showDashboard();
    } catch (error) {
      showError("无法连接云端", error, "retry-init");
    }
  }

  async function openPublicShare(token) {
    showLoading("正在打开公开线索板……");
    try {
      var data = await rpc("get_public_project", { p_token: token });
      state.publicView = true;
      state.dashboardOpen = false;
      state.current = data;
      state.role = "public";
      state.version = Number(data.version || 1);
      state.hasLock = false;
      state.lock = null;
      setRoot("");
      board.openProject(data.document, { cloud: true, readOnly: true, startMode: "preview", saveState: "公开只读" });
    } catch (error) { showError("无法打开公开链接", error, "retry-init"); }
  }

  async function handleInvite(token) {
    showLoading("正在核验编辑邀请……");
    try {
      var invite = await rpc("inspect_edit_invite", { p_token: token });
      if (!state.user) {
        showAuth({ title: "申请编辑权限", context: "登录后，你将向“" + invite.project_name + "”的所有者提交编辑申请。" });
        return;
      }
      var response = await rpc("request_edit_access", { p_token: token });
      if (response.status === "approved") {
        window.history.replaceState({}, "", appBaseUrl());
        await showDashboard();
        await openProject(response.project_id);
        return;
      }
      if (response.created) {
        client.functions.invoke("notify-access-request", { body: { requestId: response.request_id } }).catch(function () {});
      }
      setRoot(screenCard("Permission request", "申请已经送达",
        "你申请编辑“" + response.project_name + "”。所有者批准后，这个项目会出现在你的项目列表中。",
        '<div class="cloud-row"><button class="cloud-btn primary" data-cloud-action="dashboard-clean-url">进入我的项目</button>' +
        '<button class="cloud-btn" data-cloud-action="sign-out">退出登录</button></div>'));
    } catch (error) { showError("无法提交编辑申请", error, "retry-init"); }
  }

  async function loadDashboardData() {
    var results = await Promise.all([
      rpc("list_my_projects"),
      client.from("notifications").select("id,kind,title,body,payload,read_at,created_at").order("created_at", { ascending: false }).limit(30),
      rpc("list_pending_access_requests")
    ]);
    state.projects = results[0] || [];
    if (results[1].error) throw results[1].error;
    state.notifications = results[1].data || [];
    state.requests = results[2] || [];
  }

  async function showDashboard() {
    if (!state.user) { showAuth(); return; }
    await leaveCurrentProject(true);
    showLoading("正在整理你的项目……");
    try {
      await loadDashboardData();
      state.dashboardOpen = true;
      state.publicView = false;
      state.current = null;
      renderDashboard();
    } catch (error) { showError("无法读取项目列表", error, "dashboard"); }
  }

  function renderDashboard() {
    var unread = state.notifications.filter(function (item) { return !item.read_at; }).length;
    var cards = state.projects.map(function (item) {
      var roleLabel = item.role === "owner" ? "所有者" : "受邀编辑者";
      return '<article class="cloud-project-card"><div class="cloud-kicker">' + h(roleLabel) + '</div>' +
        '<h3>' + h(item.name) + '</h3><div class="cloud-project-meta">更新于 ' + h(formatDate(item.updated_at)) +
        (item.public_enabled ? '<br>公开链接已开启' : "") + '</div><div class="cloud-row">' +
        '<button class="cloud-btn primary" data-cloud-action="open-project" data-id="' + h(item.project_id) + '">打开</button>' +
        (item.role === "owner" ? '<button class="cloud-btn" data-cloud-action="open-share" data-id="' + h(item.project_id) + '">分享与成员</button>' : "") +
        '</div></article>';
    }).join("");

    var requestItems = state.requests.map(function (item) {
      return '<div class="cloud-list-item"><div class="cloud-list-copy"><strong>' + h(item.requester_email) +
        '</strong><span>申请编辑“' + h(item.project_name) + '” · ' + h(formatDate(item.requested_at)) + '</span></div>' +
        '<button class="cloud-btn primary" data-cloud-action="approve-request" data-id="' + h(item.request_id) + '">批准</button>' +
        '<button class="cloud-btn" data-cloud-action="reject-request" data-id="' + h(item.request_id) + '">拒绝</button></div>';
    }).join("");

    var notificationItems = state.notifications.map(function (item) {
      return '<div class="cloud-list-item"><div class="cloud-list-copy"><strong>' + h(item.title) + (item.read_at ? "" : " · 新") +
        '</strong><span>' + h(item.body) + ' · ' + h(formatDate(item.created_at)) + '</span></div></div>';
    }).join("");

    setRoot('<section class="cloud-screen dashboard"><div class="cloud-dashboard">' +
      '<header class="cloud-dashboard-head"><div><div class="cloud-kicker">Cloud workspace</div><h1>我的线索板</h1></div>' +
      '<div class="cloud-spacer"></div><span class="cloud-account">' + h(state.user.email || "") + '</span>' +
      '<button class="cloud-btn" data-cloud-action="import-project">导入项目HTML</button>' +
      '<button class="cloud-btn" data-cloud-action="new-project">新建项目</button>' +
      '<button class="cloud-btn" data-cloud-action="sign-out">退出</button></header>' +
      '<section class="cloud-section"><div class="cloud-section-head"><h2>项目</h2><span class="cloud-count">' + state.projects.length + '</span></div>' +
      (cards ? '<div class="cloud-project-grid">' + cards + '</div>' : '<div class="cloud-empty">还没有项目。可以导入从旧版程序导出的 HTML，或新建空白项目。</div>') + '</section>' +
      '<section class="cloud-section"><div class="cloud-section-head"><h2>待审批的编辑申请</h2><span class="cloud-count">' + state.requests.length + '</span></div>' +
      (requestItems ? '<div class="cloud-list">' + requestItems + '</div>' : '<div class="cloud-empty">没有待处理申请。</div>') + '</section>' +
      '<section class="cloud-section"><div class="cloud-section-head"><h2>通知</h2><span class="cloud-count">' + unread + ' 条未读</span>' +
      (unread ? '<button class="cloud-link-btn" data-cloud-action="mark-read">全部已读</button>' : "") + '</div>' +
      (notificationItems ? '<div class="cloud-list">' + notificationItems + '</div>' : '<div class="cloud-empty">暂无通知。</div>') +
      '</section></div></section>');
  }

  async function createProject(name) {
    var documentData = board.createBlankProject();
    documentData.name = name || "未命名线索板";
    var created = await rpc("create_project", { p_name: documentData.name, p_document: documentData });
    closeCloudModal();
    await loadDashboardData();
    renderDashboard();
    await openProject(created.id);
  }

  function extractProjectFromHtml(source) {
    if (typeof source !== "string") throw new Error("invalid_project_html");
    var scriptMatch = source.match(/<script\b[^>]*\bid=(["'])clueEmbeddedProject\1[^>]*>([\s\S]*?)<\/script>/i);
    if (!scriptMatch) throw new Error("invalid_project_html");
    var body = scriptMatch[2];
    var assignment = /window\.__CLUE_BOARD_PROJECT__\s*=\s*/.exec(body);
    if (!assignment) throw new Error("invalid_project_html");
    var jsonText = body.slice(assignment.index + assignment[0].length).trim().replace(/;\s*$/, "");
    var documentData;
    try { documentData = JSON.parse(jsonText); }
    catch (_) { throw new Error("invalid_project_html"); }
    if (!documentData || typeof documentData !== "object" || Array.isArray(documentData)) {
      throw new Error("invalid_project_html");
    }
    ["nodes", "edges", "categories", "choices", "moments"].forEach(function (key) {
      if (!Array.isArray(documentData[key])) throw new Error("invalid_project_html");
    });
    return documentData;
  }

  async function importProjectFile(file) {
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) throw new Error("project_file_too_large");
    showLoading("正在导入本地项目……");
    var source = await file.text();
    var documentData = extractProjectFromHtml(source);
    var fallbackName = String(file.name || "未命名线索板").replace(/\.html?$/i, "");
    var importedName = String(documentData.name || "").trim();
    var name = String(importedName || fallbackName || "未命名线索板").slice(0, 120);
    await rpc("create_project", { p_name: name, p_document: documentData });
    await loadDashboardData();
    state.dashboardOpen = true;
    state.current = null;
    renderDashboard();
    board.toast("项目已安全导入云端");
  }

  function chooseProjectFile() {
    var input = document.createElement("input");
    input.type = "file";
    input.accept = ".html,.htm,text/html";
    input.addEventListener("change", function () {
      importProjectFile(input.files && input.files[0]).catch(function (error) {
        showError("无法导入项目", error, "dashboard");
      });
    }, { once: true });
    input.click();
  }

  async function openProject(id) {
    showLoading("正在读取项目和编辑状态……");
    try {
      await leaveCurrentProject(true);
      var data = await rpc("get_project", { p_project_id: id });
      var lockResult = await rpc("acquire_edit_lock", { p_project_id: id, p_force: false });
      state.current = data;
      state.role = data.role;
      state.version = Number(data.version || 1);
      state.publicView = false;
      state.dashboardOpen = false;
      state.hasLock = !!lockResult.acquired;
      state.lock = lockResult;
      setRoot("");
      board.openProject(data.document, {
        cloud: true,
        readOnly: !state.hasLock,
        startMode: "edit",
        saveState: state.hasLock ? "已同步" : "只读"
      });
      startLockMonitoring();
    } catch (error) { showError("无法打开项目", error, "dashboard"); }
  }

  function scheduleSave(documentData) {
    if (!state.current || !state.hasLock || state.publicView) return;
    state.pendingDocument = documentData;
    board.setSaveState("等待同步…");
    window.clearTimeout(state.saveTimer);
    state.saveTimer = window.setTimeout(flushSave, 520);
  }

  async function flushSave() {
    window.clearTimeout(state.saveTimer);
    if (!state.pendingDocument || !state.current || !state.hasLock) return;
    if (state.saving) { state.saveAgain = true; return; }
    state.saving = true;
    var documentData = state.pendingDocument;
    state.pendingDocument = null;
    board.setSaveState("正在同步…");
    try {
      var result = await rpc("save_project", {
        p_project_id: state.current.id,
        p_document: documentData,
        p_expected_version: state.version
      });
      state.version = Number(result.version);
      state.current.name = result.name;
      board.setSaveState("已同步");
    } catch (error) {
      board.setSaveState("同步失败");
      loseEditLock(errorText(error));
      showConflictDialog(error);
    } finally {
      state.saving = false;
      if (state.saveAgain || state.pendingDocument) {
        state.saveAgain = false;
        window.setTimeout(flushSave, 30);
      }
    }
  }

  function showConflictDialog(error) {
    setRoot('<div class="cloud-modal-backdrop"><div class="cloud-dialog"><div class="cloud-kicker">Save conflict</div>' +
      '<h2>云端没有被覆盖</h2><p class="cloud-lead">' + h(errorText(error)) +
      ' 当前页面已经转为只读。你可以先导出本地备份，再重新载入云端版本。</p>' +
      '<div class="cloud-row end"><button class="cloud-btn" data-cloud-action="export-current">导出本地备份</button>' +
      '<button class="cloud-btn primary" data-cloud-action="reload-current">重新载入</button></div></div></div>');
  }

  async function acquireLock(force) {
    if (!state.current || state.publicView) return;
    try {
      var result = await rpc("acquire_edit_lock", { p_project_id: state.current.id, p_force: !!force });
      state.lock = result;
      state.hasLock = !!result.acquired;
      board.setReadOnly(!state.hasLock);
      board.setSaveState(state.hasLock ? "已同步" : "只读");
      if (!state.hasLock) board.toast((result.user_email || "其他人") + "正在编辑");
      startLockMonitoring();
    } catch (error) { board.toast(errorText(error)); }
  }

  async function releaseLock() {
    if (!state.current || !state.hasLock || state.publicView) return;
    try {
      await flushSave();
      await rpc("release_edit_lock", { p_project_id: state.current.id });
    } catch (_) {}
    state.hasLock = false;
    state.lock = null;
    board.setReadOnly(true);
    board.setSaveState("只读");
    stopLockMonitoring();
  }

  function loseEditLock(reason) {
    state.hasLock = false;
    state.pendingDocument = null;
    window.clearTimeout(state.saveTimer);
    board.setReadOnly(true);
    board.setSaveState("只读");
    if (reason) board.toast(reason);
  }

  async function refreshLock() {
    if (!state.current || state.publicView) return;
    try {
      var data = await rpc("get_project", { p_project_id: state.current.id });
      state.lock = data.lock;
      var mine = !!(data.lock && state.user && data.lock.user_id === state.user.id);
      if (state.hasLock && !mine) loseEditLock("编辑权已被释放或由所有者接管");
      injectTopControls();
    } catch (_) {}
  }

  function startLockMonitoring() {
    stopLockMonitoring();
    if (!state.current || state.publicView) return;
    if (state.hasLock) {
      state.heartbeatTimer = window.setInterval(async function () {
        try {
          var alive = await rpc("heartbeat_edit_lock", { p_project_id: state.current.id });
          if (!alive) loseEditLock("编辑权已被释放或由所有者接管");
        } catch (_) { loseEditLock("与云端失去连接，已切换为只读"); }
      }, 15000);
    }
    state.lockChannel = client.channel("edit-lock-" + state.current.id)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "edit_locks", filter: "project_id=eq." + state.current.id
      }, function () { refreshLock(); })
      .subscribe();
  }

  function stopLockMonitoring() {
    window.clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
    if (state.lockChannel) client.removeChannel(state.lockChannel);
    state.lockChannel = null;
  }

  async function leaveCurrentProject(release) {
    if (!state.current) return;
    if (release && state.hasLock) {
      try { await flushSave(); await rpc("release_edit_lock", { p_project_id: state.current.id }); } catch (_) {}
    }
    stopLockMonitoring();
    state.current = null;
    state.hasLock = false;
    state.lock = null;
    state.pendingDocument = null;
  }

  function lockLabel() {
    if (state.publicView) return { text: "公开只读", cls: "locked" };
    if (state.hasLock) return { text: "正在编辑", cls: "editing" };
    if (state.lock && state.lock.user_email) return { text: state.lock.user_email + " 正在编辑", cls: "locked" };
    return { text: "当前只读", cls: "locked" };
  }

  function injectTopControls() {
    if (!state.current) return;
    var header = document.querySelector("#app .topbar");
    if (!header || header.querySelector(".cloud-top-controls")) return;
    var label = lockLabel();
    var holderIsOther = state.lock && state.user && state.lock.user_id && state.lock.user_id !== state.user.id;
    var controls = document.createElement("div");
    controls.className = "cloud-top-controls";
    controls.innerHTML = '<span class="cloud-lock-pill ' + label.cls + '"><span class="cloud-lock-dot"></span>' + h(label.text) + '</span>' +
      (state.publicView
        ? '<button class="cloud-btn" data-cloud-action="public-login">登录／我的项目</button>'
        : '<button class="cloud-btn" data-cloud-action="dashboard">我的项目</button>' +
          (state.role === "owner" ? '<button class="cloud-btn" data-cloud-action="share-current">分享</button>' : "") +
          (state.hasLock
            ? '<button class="cloud-btn" data-cloud-action="end-edit">结束编辑</button>'
            : (state.role === "owner" && holderIsOther
              ? '<button class="cloud-btn primary" data-cloud-action="take-over">接管</button>'
              : '<button class="cloud-btn" data-cloud-action="start-edit">开始编辑</button>')) +
          '<button class="cloud-btn" data-cloud-action="notifications">通知</button>' +
          (state.notifications.some(function (item) { return !item.read_at; }) ? '<span class="cloud-notification-dot"></span>' : "")
      );
    header.appendChild(controls);
    if (state.publicView || !state.hasLock) {
      var editMode = header.querySelector('[data-action="mode-edit"]');
      if (editMode) editMode.textContent = "查看结构";
    }
    if (state.publicView) {
      var editableExport = header.querySelector('[data-action="export-html"]');
      if (editableExport) editableExport.remove();
    }
  }

  async function openShare(projectId) {
    try {
      var data = await rpc("get_project", { p_project_id: projectId });
      if (data.role !== "owner") throw new Error("owner_required");
      state.shareProject = data;
      state.lastInviteUrl = "";
      state.members = await rpc("list_project_members", { p_project_id: projectId }) || [];
      renderShareDialog();
    } catch (error) { board.toast(errorText(error)); }
  }

  function renderShareDialog() {
    var p = state.shareProject;
    if (!p) return;
    var publicUrl = p.public_enabled && p.public_token ? appBaseUrl() + "?share=" + p.public_token : "";
    var members = state.members.map(function (member) {
      return '<div class="cloud-list-item"><div class="cloud-list-copy"><strong>' + h(member.email) +
        '</strong><span>编辑者 · ' + h(formatDate(member.created_at)) + '</span></div>' +
        '<button class="cloud-btn danger" data-cloud-action="revoke-member" data-project="' + h(p.id) + '" data-id="' + h(member.user_id) + '">撤销</button></div>';
    }).join("");
    setRoot('<div class="cloud-modal-backdrop"><div class="cloud-dialog wide"><div class="cloud-kicker">Share & access</div>' +
      '<h2>' + h(p.name) + '</h2><p class="cloud-lead">公开链接无需登录；编辑链接只用于提交申请，所有者批准后才会生效。</p>' +
      '<div class="cloud-section-head"><h2>公开只读链接</h2></div>' +
      (p.public_enabled
        ? '<div class="cloud-field"><input readonly value="' + h(publicUrl) + '"></div><div class="cloud-row">' +
          '<button class="cloud-btn primary" data-cloud-action="copy-text" data-value="' + h(publicUrl) + '">复制链接</button>' +
          '<button class="cloud-btn" data-cloud-action="rotate-public">更换链接</button>' +
          '<button class="cloud-btn danger" data-cloud-action="toggle-public" data-enabled="false">关闭公开访问</button></div>'
        : '<div class="cloud-status">公开访问尚未开启。</div><div class="cloud-row" style="margin-top:10px"><button class="cloud-btn primary" data-cloud-action="toggle-public" data-enabled="true">开启并生成链接</button></div>') +
      '<div class="cloud-divider"></div><div class="cloud-section-head"><h2>编辑邀请链接</h2></div>' +
      '<p class="cloud-note">邀请链接30天内有效。获得链接的人仍需登录并等待你批准。</p>' +
      (state.lastInviteUrl ? '<div class="cloud-field"><input readonly value="' + h(state.lastInviteUrl) + '"></div>' : "") +
      '<div class="cloud-row"><button class="cloud-btn primary" data-cloud-action="create-invite">生成新的编辑邀请</button>' +
      (state.lastInviteUrl ? '<button class="cloud-btn" data-cloud-action="copy-text" data-value="' + h(state.lastInviteUrl) + '">复制邀请</button>' : "") + '</div>' +
      '<div class="cloud-divider"></div><div class="cloud-section-head"><h2>已有编辑者</h2><span class="cloud-count">' + state.members.length + '</span></div>' +
      (members ? '<div class="cloud-list">' + members + '</div>' : '<div class="cloud-empty">尚无受邀编辑者。</div>') +
      '<div class="cloud-divider"></div><div class="cloud-row between"><button class="cloud-btn danger" data-cloud-action="delete-project" data-id="' + h(p.id) + '">删除项目</button>' +
      '<button class="cloud-btn primary" data-cloud-action="close-cloud-modal">完成</button></div></div></div>');
  }

  function closeCloudModal() {
    state.shareProject = null;
    state.members = [];
    state.lastInviteUrl = "";
    if (state.dashboardOpen) renderDashboard(); else setRoot("");
  }

  async function notifyOwnerRequest(requestId) {
    try { await client.functions.invoke("notify-access-request", { body: { requestId: requestId } }); }
    catch (_) {}
  }

  function subscribeNotifications() {
    if (!state.user) return;
    if (state.notificationChannel) client.removeChannel(state.notificationChannel);
    state.notificationChannel = client.channel("notifications-" + state.user.id)
      .on("postgres_changes", {
        event: "INSERT", schema: "public", table: "notifications", filter: "user_id=eq." + state.user.id
      }, async function (payload) {
        state.notifications.unshift(payload.new);
        board.toast(payload.new.title || "收到新通知");
        if (state.dashboardOpen) {
          try { state.requests = await rpc("list_pending_access_requests") || []; } catch (_) {}
          renderDashboard();
        } else injectTopControls();
      }).subscribe();
  }

  async function signOut() {
    await leaveCurrentProject(true);
    if (state.notificationChannel) client.removeChannel(state.notificationChannel);
    state.notificationChannel = null;
    await client.auth.signOut();
    state.session = null; state.user = null; state.projects = []; state.notifications = []; state.requests = [];
    showAuth();
  }

  async function markRead() {
    try {
      await rpc("mark_notifications_read");
      state.notifications.forEach(function (item) { if (!item.read_at) item.read_at = new Date().toISOString(); });
      renderDashboard();
    } catch (error) { board.toast(errorText(error)); }
  }

  function showNewProjectDialog() {
    setRoot('<div class="cloud-modal-backdrop"><div class="cloud-dialog"><div class="cloud-kicker">New project</div><h2>新建线索板</h2>' +
      '<div class="cloud-field"><label>项目名称</label><input id="newProjectName" value="未命名线索板"></div>' +
      '<div class="cloud-row end"><button class="cloud-btn" data-cloud-action="dashboard">取消</button>' +
      '<button class="cloud-btn primary" data-cloud-action="create-project-submit">创建</button></div></div></div>');
  }

  async function handleAction(target) {
    var action = target.dataset.cloudAction;
    var id = target.dataset.id;
    if (state.busy && action !== "copy-text") return;
    try {
      if (action === "oauth-login") { await oauthLogin(target.dataset.provider || ""); return; }
      if (action === "use-offline") { setRoot(""); return; }
      if (action === "retry-init") { await initialize(); return; }
      if (action === "public-login") { window.history.replaceState({}, "", appBaseUrl()); if (state.user) await showDashboard(); else showAuth(); return; }
      if (action === "dashboard-clean-url") { window.history.replaceState({}, "", appBaseUrl()); await showDashboard(); return; }
      if (action === "dashboard") { await showDashboard(); return; }
      if (action === "sign-out") { await signOut(); return; }
      if (action === "import-project") { chooseProjectFile(); return; }
      if (action === "new-project") { showNewProjectDialog(); return; }
      if (action === "create-project-submit") {
        var input = document.getElementById("newProjectName");
        await createProject(input && input.value.trim() ? input.value.trim() : "未命名线索板"); return;
      }
      if (action === "open-project") { await openProject(id); return; }
      if (action === "share-current") { await openShare(state.current.id); return; }
      if (action === "open-share") { await openShare(id); return; }
      if (action === "close-cloud-modal") { closeCloudModal(); return; }
      if (action === "start-edit") { await acquireLock(false); return; }
      if (action === "take-over") { await acquireLock(true); return; }
      if (action === "end-edit") { await releaseLock(); return; }
      if (action === "notifications") { await showDashboard(); return; }
      if (action === "export-current") { board.exportEditable(); return; }
      if (action === "reload-current") { setRoot(""); await openProject(state.current.id); return; }
      if (action === "approve-request") {
        state.busy = true; await rpc("approve_access_request", { p_request_id: id }); await loadDashboardData(); state.busy = false; renderDashboard(); return;
      }
      if (action === "reject-request") {
        state.busy = true; await rpc("reject_access_request", { p_request_id: id }); await loadDashboardData(); state.busy = false; renderDashboard(); return;
      }
      if (action === "mark-read") { await markRead(); return; }
      if (action === "toggle-public") {
        var result = await rpc("set_public_sharing", { p_project_id: state.shareProject.id, p_enabled: target.dataset.enabled === "true" });
        state.shareProject.public_enabled = result.enabled; state.shareProject.public_token = result.token; renderShareDialog(); return;
      }
      if (action === "rotate-public") {
        var token = await rpc("rotate_public_share_token", { p_project_id: state.shareProject.id });
        state.shareProject.public_token = token; renderShareDialog(); return;
      }
      if (action === "create-invite") {
        var invite = await rpc("create_edit_invite", { p_project_id: state.shareProject.id });
        state.lastInviteUrl = appBaseUrl() + "?invite=" + invite.token; renderShareDialog(); return;
      }
      if (action === "copy-text") { await copyText(target.dataset.value || ""); return; }
      if (action === "revoke-member") {
        if (!window.confirm("撤销这个账号的编辑权限？")) return;
        await rpc("revoke_project_member", { p_project_id: target.dataset.project, p_user_id: id });
        state.members = await rpc("list_project_members", { p_project_id: target.dataset.project }) || []; renderShareDialog(); return;
      }
      if (action === "delete-project") {
        if (!window.confirm("永久删除这个云端项目？建议先导出HTML备份。")) return;
        await rpc("delete_project", { p_project_id: id }); closeCloudModal(); await showDashboard(); return;
      }
    } catch (error) {
      state.busy = false;
      board.toast(errorText(error));
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      board.toast("链接已复制");
    } catch (_) {
      var area = document.createElement("textarea");
      area.value = text; document.body.appendChild(area); area.select(); document.execCommand("copy"); area.remove();
      board.toast("链接已复制");
    }
  }

  document.addEventListener("click", function (event) {
    var target = event.target.closest("[data-cloud-action]");
    if (!target) return;
    event.preventDefault();
    handleAction(target);
  });

  window.addEventListener("pagehide", function () {
    if (!state.current || !state.hasLock || !state.session) return;
    try {
      fetch(config.supabaseUrl + "/rest/v1/rpc/release_edit_lock", {
        method: "POST", keepalive: true,
        headers: {
          apikey: config.supabasePublishableKey,
          Authorization: "Bearer " + state.session.access_token,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ p_project_id: state.current.id })
      });
    } catch (_) {}
  });

  initialize();
}());
