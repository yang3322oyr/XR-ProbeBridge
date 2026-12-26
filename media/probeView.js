(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");
  const logoUri = document.body.dataset.logo || "";

  // Compact, original line icons. No font or remote resource is required.
  const ICONS = {
    scan: '<path d="M20 12a8 8 0 0 1-14.8 4.3M4 12a8 8 0 0 1 14.8-4.3"/><path d="M19 4v5h-5M5 20v-5h5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    pointer: '<path d="M7 4l11 8-5 .8-2.8 4.7z"/>',
    broadcast: '<circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.5 5.5a9.2 9.2 0 0 0 0 13M18.5 5.5a9.2 9.2 0 0 1 0 13"/>',
    radio: '<circle cx="12" cy="15" r="2.2"/><path d="M7.5 10.5a6.4 6.4 0 0 1 9 0M4.5 7.5a10.7 10.7 0 0 1 15 0M12 15v6"/>',
    usb: '<path d="M12 3v18M12 6l-3-3M12 6l3-3M12 14l-5-3v-3M12 16l5-3V8"/><circle cx="7" cy="7" r="1.3" fill="currentColor" stroke="none"/><rect x="16" y="5" width="3" height="3" rx=".5"/>',
    checkCircle: '<circle cx="12" cy="12" r="9"/><path d="M8 12.3l2.7 2.7L16.2 9"/>',
    check: '<path d="M5 12.5l4.4 4.4L19 7.3"/>',
    alert: '<path d="M12 4L2.8 19.2h18.4z"/><path d="M12 9.5v5M12 17.2v.2"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 10.5v6M12 7.2v.2"/>',
    history: '<path d="M4 5v5h5"/><path d="M5.6 9A8 8 0 1 1 6 17"/><path d="M12 8v5l3 2"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3.2 2"/>',
    chevron: '<path d="M6 9l6 6 6-6"/>',
    cpu: '<rect x="6.5" y="6.5" width="11" height="11" rx="1.6"/><rect x="9.5" y="9.5" width="5" height="5" rx=".8"/><path d="M9 3v3.5M15 3v3.5M9 17.5V21M15 17.5V21M3 9h3.5M3 15h3.5M17.5 9H21M17.5 15H21"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M18.5 5.5l-1.7 1.7M7.2 16.8l-1.7 1.7"/><circle cx="12" cy="12" r="6.8"/>',
    link: '<path d="M10.5 13.5a4 4 0 0 0 5.7 0l2.2-2.2a4 4 0 0 0-5.7-5.7l-1.3 1.3"/><path d="M13.5 10.5a4 4 0 0 0-5.7 0l-2.2 2.2a4 4 0 0 0 5.7 5.7l1.3-1.3"/>',
    undo: '<path d="M9 14l-4-4 4-4"/><path d="M5 10h8.2a5.8 5.8 0 0 1 0 11.6H10"/>',
    pulse: '<path d="M2.5 12h4l2-6 4.3 12 2.2-6h6.5"/>',
    wifi: '<path d="M2.8 8.8a14 14 0 0 1 18.4 0M6.2 12.4a9.2 9.2 0 0 1 11.6 0M9.3 15.9a4.5 4.5 0 0 1 5.4 0"/><circle cx="12" cy="19.2" r="1.2" fill="currentColor" stroke="none"/>',
    settings: '<path d="M4 7h8M16 7h4M4 17h4M12 17h8"/><circle cx="14" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6.5 7l.8 13h9.4l.8-13M10 11v5M14 11v5"/>',
    zap: '<path d="M13.2 2.8L5 13.6h6l-.5 7.6L19 10.4h-6.1z"/>',
    cloud: '<path d="M7.2 18.5h10.1a4 4 0 0 0 .4-8 6 6 0 0 0-11.5 1.2 3.5 3.5 0 0 0 1 6.8z"/><path d="M12 11v6M9.5 14.3L12 16.8l2.5-2.5"/>',
    output: '<path d="M5 5h14v14H5zM8.5 9l2.5 2.5L13.5 9M8.5 15h7"/>'
  };

  function icon(name) {
    const body = ICONS[name] || "";
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + "</svg>";
  }

  function esc(value) {
    const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return String(value === undefined || value === null ? "" : value).replace(/[&<>"']/g, (ch) => map[ch]);
  }

  function button(command, label, iconName, classes, disabled, hint) {
    return (
      '<button type="button" class="btn ' +
      (classes || "") +
      '" data-command="' +
      esc(command) +
      '"' +
      (disabled ? ' disabled aria-disabled="true"' : "") +
      ' title="' +
      esc(hint || label) +
      '">' +
      icon(iconName) +
      "<span>" +
      esc(label) +
      "</span></button>"
    );
  }

  function tile(command, iconName, title, subtitle, options) {
    const opts = options || {};
    return (
      '<button type="button" class="btn tile ' +
      (opts.className || "") +
      '" data-command="' +
      esc(command) +
      '"' +
      (opts.disabled ? ' disabled aria-disabled="true"' : "") +
      ' title="' +
      esc(opts.hint || title + " — " + subtitle) +
      '"><span class="tile-icon">' +
      icon(iconName) +
      '</span><span class="tile-copy"><strong>' +
      esc(title) +
      "</strong><small>" +
      esc(subtitle) +
      "</small></span></button>"
    );
  }

  function renderStatus(status) {
    const tone = status.tone || "idle";
    const badge = tone === "online" ? "在线" : tone === "history" ? "离线" : "";
    const meta = Array.isArray(status.meta) ? status.meta : [];
    return (
      '<section class="status-card ' +
      esc(tone) +
      '" aria-label="探针状态">' +
      '<div class="status-head"><span class="status-dot"></span><span class="status-title">' +
      esc(status.heading) +
      "</span>" +
      (badge ? '<span class="status-badge">' + esc(badge) + "</span>" : "") +
      "</div>" +
      '<div class="status-primary">' +
      esc(status.primary) +
      "</div>" +
      (status.secondary ? '<div class="status-secondary">' + esc(status.secondary) + "</div>" : "") +
      (meta.length
        ? '<div class="meta-grid">' +
          meta
            .map((pair) => '<div class="meta-box"><span>' + esc(pair[0]) + "</span><strong>" + esc(pair[1]) + "</strong></div>")
            .join("") +
          "</div>"
        : "") +
      '<div class="status-hint">' +
      esc(status.hint) +
      "</div></section>"
    );
  }

  function renderOnlineProbe(probe) {
    return (
      '<button type="button" class="probe-tile' +
      (probe.selected ? " selected" : "") +
      '" data-command="xrProbeBridge.selectProbe" data-endpoint="' +
      esc(probe.endpoint) +
      '" aria-pressed="' +
      (probe.selected ? "true" : "false") +
      '" title="设为当前探针：' +
      esc(probe.name) +
      '"><span class="probe-icon">' +
      icon(probe.selected ? "checkCircle" : probe.kind === "usb" ? "usb" : "radio") +
      '</span><span class="probe-copy"><strong>' +
      esc(probe.name) +
      "</strong><span>" +
      esc(probe.endpoint) +
      "</span><small>" +
      esc(probe.kindLabel) +
      (probe.chip ? " · " + esc(probe.chip) : "") +
      (probe.fw ? " · fw " + esc(probe.fw) : "") +
      "</small></span>" +
      (probe.selected ? '<span class="current-tag">当前</span>' : "") +
      "</button>"
    );
  }

  function renderOnline(vm) {
    const count = vm.counts.online;
    const content = vm.onlineProbes.length
      ? '<div class="probe-grid">' + vm.onlineProbes.map(renderOnlineProbe).join("") + "</div>"
      : '<button type="button" class="empty-tile" data-command="xrProbeBridge.scanProbes" title="重新扫描 XR 探针"><span>' +
        icon("broadcast") +
        "</span><span><strong>未发现在线探针</strong><small>点击重新扫描 Wi‑Fi mDNS / USB</small></span></button>";
    return (
      '<section class="panel" aria-label="在线 XR 探针">' +
      '<div class="panel-head"><div class="panel-title"><span>在线 XR 探针</span><span class="count ' +
      (count > 0 ? "on" : "") +
      '">' +
      count +
      "</span></div></div>" +
      content +
      "</section>"
    );
  }

  function renderHistory(vm) {
    if (!vm.historyProbes.length) return "";
    const items = vm.historyProbes
      .map(
        (probe) =>
          '<div class="history-item' +
          (probe.selected ? " last-selected" : "") +
          '" title="' +
          esc(probe.selected ? "上次选择的地址，但本次未确认在线" : "历史/未验证地址，不代表已连接") +
          '"><span class="history-icon">' +
          icon("clock") +
          '</span><span class="history-copy"><strong>' +
          esc(probe.name) +
          "</strong><span>本次未发现 · " +
          esc(probe.endpoint) +
          "</span><small>" +
          esc(probe.kindLabel) +
          (probe.lastSeenText ? " · 上次在线 " + esc(probe.lastSeenText) : " · 尚无在线记录") +
          (probe.selected ? " · 上次选择" : "") +
          "</small></span></div>"
      )
      .join("");
    return (
      '<details class="panel history"><summary><span class="history-title">' +
      icon("history") +
      "<span>历史/未验证地址</span><span class=\"count\">" +
      vm.counts.history +
      '</span></span><span class="history-chevron">' +
      icon("chevron") +
      '</span><span class="history-subtitle">不计为已连接 · 本次扫描未发现</span></summary>' +
      '<div class="history-list">' +
      items +
      '</div><p class="history-note">可能未上电或未连接、Wi‑Fi 地址变化、USB 已拔出，或探针正被其它程序占用。确认连接后重新扫描即可恢复为在线。</p></details>'
    );
  }

  function renderIntegration(vm) {
    const integration = vm.integration;
    const ok = integration.level === "ok";
    const warning = integration.level === "warning";
    const noticeIcon = ok ? "checkCircle" : warning ? "alert" : "info";
    const prepareReason = vm.canPrepareOfficial
      ? "准备官方 EmberProbe 集成"
      : vm.status.tone === "online"
        ? "自动准备目前仅支持 Wi‑Fi/TCP 探针"
        : "请先扫描并选择在线的 Wi‑Fi/TCP 探针";
    return (
      '<section class="panel" aria-label="官方 EmberProbe 集成">' +
      '<div class="panel-head"><div class="panel-title">' +
      icon("link") +
      "<span>官方 EmberProbe 集成</span></div>" +
      '<span class="pill ' +
      esc(integration.level) +
      '">' +
      icon(noticeIcon) +
      esc(integration.label) +
      "</span></div>" +
      '<div class="notice ' +
      esc(integration.level) +
      '">' +
      icon(noticeIcon) +
      "<span>" +
      esc(integration.summary) +
      "</span></div>" +
      button("xrProbeBridge.prepareOfficial", "准备官方集成", "gear", "primary wide", !vm.canPrepareOfficial, prepareReason) +
      '<div class="grid two">' +
      tile("xrProbeBridge.chooseTarget", "cpu", "MCU 目标", "选择 OpenOCD target") +
      tile("xrProbeBridge.showDiagnostics", "pulse", "连接诊断", "输出设置与探测状态") +
      "</div>" +
      button("xrProbeBridge.restoreOfficial", "撤销官方集成设置", "undo", "small wide", false, "恢复准备前的三个公开设置") +
      "</section>"
    );
  }

  function renderMaintenance(vm) {
    const disabled = !vm.canAccessWifi;
    const reason = "需要先扫描并选择在线的 Wi‑Fi/TCP 探针";
    const options = { disabled, hint: reason };
    return (
      '<section class="panel" aria-label="Wi‑Fi 与维护">' +
      '<div class="panel-head"><div class="panel-title">' +
      icon("wifi") +
      "<span>Wi‑Fi 与维护</span></div>" +
      '<span class="pill ' +
      (disabled ? "" : "ok") +
      '">' +
      (disabled ? "需在线探针" : "可用") +
      "</span></div>" +
      '<div class="grid two">' +
      tile("xrProbeBridge.wifiStatus", "info", "查询 Wi‑Fi", "状态 · IP · RSSI", options) +
      tile("xrProbeBridge.wifiConfigure", "settings", "配置 Wi‑Fi", "写入并重连", options) +
      tile("xrProbeBridge.wifiClear", "trash", "清除 Wi‑Fi", "清除热点参数", options) +
      tile("xrProbeBridge.flashTarget", "zap", "目标烧录", "OpenOCD · 写入校验", options) +
      tile("xrProbeBridge.flashProbeFirmware", "cloud", "探针固件升级", "esptool · ESP 芯片", { className: "span-2", hint: "升级 XR 探针本体的 ESP 固件；这是实验性维护流程" }) +
      "</div></section>"
    );
  }

  function render(vm) {
    const wasHistoryOpen = Boolean(app.querySelector("details.history[open]"));
    app.innerHTML =
      '<div class="topline"><div class="brand">' +
      (logoUri ? '<img src="' + esc(logoUri) + '" alt="">' : "") +
      '<span class="brand-name">XR ProbeBridge</span>' +
      (vm.version ? '<span class="version">v' + esc(vm.version) + "</span>" : "") +
      "</div>" +
      '<button type="button" class="icon-btn" data-command="xrProbeBridge.scanProbes" aria-label="扫描 XR 探针" title="扫描 XR 探针（mDNS + USB）">' +
      icon("scan") +
      "</button></div>" +
      renderStatus(vm.status) +
      button("xrProbeBridge.scanProbes", "扫描 XR 探针", "scan", "primary wide") +
      '<div class="grid two">' +
      button("xrProbeBridge.addProbe", "添加地址", "plus", "small", false, "手动保存 host:port 地址（未验证，不自动选为当前）") +
      button("xrProbeBridge.selectProbe", "选择探针", "pointer", "small", !vm.canSelect, vm.canSelect ? "从在线探针中选择当前探针" : "当前没有在线探针可选") +
      "</div>" +
      renderOnline(vm) +
      renderHistory(vm) +
      renderIntegration(vm) +
      renderMaintenance(vm) +
      '<div class="footer">独立第三方扩展 · MIT · 在线状态仅在本次会话有效</div>';
    if (wasHistoryOpen) {
      const details = app.querySelector("details.history");
      if (details) details.open = true;
    }
  }

  app.addEventListener("click", (event) => {
    const target = event.target.closest("button[data-command]");
    if (!target || target.disabled) return;
    const command = target.dataset.command;
    if (command === "xrProbeBridge.selectProbe") {
      const endpoint = target.dataset.endpoint;
      if (!endpoint) return;
      vscode.postMessage({ type: "command", command, endpoint });
      return;
    }
    vscode.postMessage({ type: "command", command });
  });

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message && message.type === "state" && message.viewModel) render(message.viewModel);
  });

  vscode.postMessage({ type: "ready" });
})();
