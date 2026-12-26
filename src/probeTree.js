"use strict";

const vscode = require("vscode");

function sameProbe(a, b) {
  if (!a || !b) return false;
  return String(a.endpoint || "").toLowerCase() === String(b.endpoint || "").toLowerCase();
}

function lastSeenText(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

function action(id, label, description, icon, command, args) {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.id = `action:${id}`;
  item.description = description;
  item.iconPath = new vscode.ThemeIcon(icon);
  item.command = { command, title: label, arguments: args };
  item.contextValue = "xrProbeBridge.action";
  return item;
}

class ProbeTreeProvider {
  constructor(getState, log) {
    this._getState = getState;
    this._log = log;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
  }

  refresh() {
    this._emitter.fire(undefined);
  }

  dispose() {
    this._emitter.dispose();
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    if (element) return element.children || [];
    const state = this._getState();
    const selected = state.selected;
    const probes = Array.isArray(state.probes) ? state.probes : [];
    const onlineProbes = probes.filter((probe) => probe.online === true);
    const offlineProbes = probes.filter((probe) => probe.online !== true);
    const selectedOnline = selected && selected.online === true;
    const items = [];

    let statusLabel;
    let statusDescription;
    let statusIcon;
    let statusTooltip;
    if (selectedOnline) {
      statusLabel = `当前在线：${selected.serial || selected.name || selected.endpoint}`;
      statusDescription = selected.endpoint;
      statusIcon = "radio-tower";
      statusTooltip = [
        "**XR ProbeBridge**",
        "",
        `当前在线探针：\`${selected.endpoint}\``,
        "",
        `序列号：${selected.serial || "未知"}`,
        "",
        `连接方式：${selected.kind === "usb" ? "USB" : "Wi‑Fi/TCP"}`,
        "",
        "本次扫描已确认在线。",
        "",
        `官方集成：${state.integration?.summary || "未准备"}`
      ].join("\n");
    } else if (selected) {
      // A persisted selection is NOT a live connection. The selection is kept
      // as history so the user can recognise it, but it is never called current.
      statusLabel = state.hasScanned ? "未发现在线 XR 探针" : "尚未确认探针在线";
      statusDescription = `上次选择：${selected.endpoint}`;
      statusIcon = "warning";
      statusTooltip = [
        "**XR ProbeBridge**",
        "",
        `上次选择：\`${selected.endpoint}\``,
        "",
        state.hasScanned
          ? "最近一次扫描没有发现它，可能未上电/未连接、Wi‑Fi 地址变化、USB 已拔出，或探针正被其它程序占用。"
          : "本次会话尚未扫描，保存的历史记录不代表探针现在已经连接。",
        "",
        "历史/未验证地址不能作为当前在线探针执行硬件操作。请确认探针已连接后点击「扫描 XR 探针」。"
      ].join("\n");
    } else {
      statusLabel = state.hasScanned ? "未发现在线 XR 探针" : "尚未选择 XR 探针";
      statusDescription = state.hasScanned ? "历史地址不代表已连接，请检查连接后重新扫描" : "点击右侧刷新扫描，或手动添加地址";
      statusIcon = "circle-outline";
      statusTooltip = [
        "**XR ProbeBridge**",
        "",
        "先扫描发现 XR 探针，或手动输入 `host:port`。",
        "",
        "提示：官方 EmberProbe 的“已连接调试器”不会列出 Wi‑Fi TCP 探针，这是正常的。"
      ].join("\n");
    }
    const status = new vscode.TreeItem(statusLabel, vscode.TreeItemCollapsibleState.None);
    status.id = "status:current";
    status.description = statusDescription;
    status.tooltip = new vscode.MarkdownString(statusTooltip);
    status.iconPath = new vscode.ThemeIcon(statusIcon);
    status.command = selectedOnline
      ? { command: "xrProbeBridge.selectProbe", title: "选择当前探针" }
      : { command: "xrProbeBridge.scanProbes", title: "扫描 XR 探针" };
    items.push(status);

    if (state.integration?.level === "warning") {
      const warning = new vscode.TreeItem("官方集成待检查", vscode.TreeItemCollapsibleState.None);
      warning.id = "status:integration";
      warning.description = state.integration.summary;
      warning.iconPath = new vscode.ThemeIcon("warning");
      warning.command = { command: "xrProbeBridge.showDiagnostics", title: "显示 XR ProbeBridge 诊断" };
      warning.tooltip = "打开诊断输出，检查官方 EmberProbe 的 XR-DAP 后端是否真正接管。";
      items.push(warning);
    }

    const onlineGroup = new vscode.TreeItem(
      `在线 XR 探针 (${onlineProbes.length})`,
      vscode.TreeItemCollapsibleState.Expanded
    );
    onlineGroup.id = "group:onlineProbes";
    onlineGroup.iconPath = new vscode.ThemeIcon("broadcast");
    onlineGroup.children = onlineProbes.length
      ? onlineProbes.map((probe) => this._onlineProbeItem(probe, selected))
      : [action("no-online-probes", "未发现在线探针，点击重新扫描", "", "search", "xrProbeBridge.scanProbes")];
    items.push(onlineGroup);

    if (offlineProbes.length) {
      const offlineGroup = new vscode.TreeItem(
        `历史/未验证地址 (${offlineProbes.length})`,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      offlineGroup.id = "group:offlineProbes";
      offlineGroup.iconPath = new vscode.ThemeIcon("history");
      offlineGroup.description = "不计为已连接";
      offlineGroup.tooltip = new vscode.MarkdownString(
        [
          "**历史/手动地址（不代表在线）**",
          "",
          "这些地址来自上次发现、手动添加或 EmberProbe 设置。",
          "",
          "本次扫描没有确认它们在线，因此不会计入“在线 XR 探针”，也不能设为当前探针。"
        ].join("\n")
      );
      offlineGroup.children = offlineProbes.map((probe) => this._offlineProbeItem(probe, selected));
      items.push(offlineGroup);
    }

    const probeActions = new vscode.TreeItem("探针", vscode.TreeItemCollapsibleState.Expanded);
    probeActions.id = "group:probeActions";
    probeActions.iconPath = new vscode.ThemeIcon("tools");
    probeActions.children = [
      action("scan", "扫描 XR 探针", "Wi‑Fi mDNS + USB", "refresh", "xrProbeBridge.scanProbes"),
      action("add", "手动添加探针地址…", "host:port", "add", "xrProbeBridge.addProbe"),
      action("select", "选择当前探针…", "", "list-selection", "xrProbeBridge.selectProbe")
    ];
    items.push(probeActions);

    const official = new vscode.TreeItem("官方 EmberProbe 集成", vscode.TreeItemCollapsibleState.Expanded);
    official.id = "group:official";
    official.iconPath = new vscode.ThemeIcon("link");
    official.description = state.integration?.summary || "未准备";
    official.children = [
      action("target", "选择 OpenOCD MCU 目标…", "", "list-tree", "xrProbeBridge.chooseTarget"),
      action("prepare", "准备官方 EmberProbe 集成", "生成配置并写公开设置", "gear", "xrProbeBridge.prepareOfficial"),
      action("restore", "撤销官方集成设置", "恢复原公开设置", "discard", "xrProbeBridge.restoreOfficial"),
      action("diagnostics", "显示连接诊断", "", "output", "xrProbeBridge.showDiagnostics")
    ];
    items.push(official);

    const maintenance = new vscode.TreeItem("Wi‑Fi 与维护", vscode.TreeItemCollapsibleState.Expanded);
    maintenance.id = "group:maintenance";
    maintenance.iconPath = new vscode.ThemeIcon("wifi");
    maintenance.children = [
      action("wifiStatus", "查询探针 Wi‑Fi 状态", "", "info", "xrProbeBridge.wifiStatus"),
      action("wifiConfigure", "配置探针 Wi‑Fi…", "写入探针并重连", "settings-gear", "xrProbeBridge.wifiConfigure"),
      action("wifiClear", "清除探针保存的 Wi‑Fi", "", "trash", "xrProbeBridge.wifiClear"),
      action("flashTarget", "XR 烧录目标固件…", "由本助手启动 OpenOCD", "zap", "xrProbeBridge.flashTarget"),
      action("flashProbe", "升级 XR 探针 ESP 固件…", "esptool", "cloud-download", "xrProbeBridge.flashProbeFirmware")
    ];
    items.push(maintenance);
    return items;
  }

  _onlineProbeItem(probe, selected) {
    const item = new vscode.TreeItem(probe.serial || probe.name || probe.endpoint, vscode.TreeItemCollapsibleState.None);
    item.id = `probe:online:${probe.kind}:${probe.endpoint}`;
    const details = [];
    if (probe.chip) details.push(probe.chip);
    if (probe.fw) details.push(`fw ${probe.fw}`);
    details.push(probe.endpoint);
    item.description = details.join(" · ");
    item.tooltip = new vscode.MarkdownString(
      [
        sameProbe(probe, selected) ? "**当前在线探针**" : "**在线探针** · 点击设为当前探针",
        "",
        `- 类型：${probe.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP"}`,
        `- 端点：\`${probe.endpoint}\``,
        probe.serial ? `- 序列号：\`${probe.serial}\`` : "",
        probe.chip ? `- 芯片：${probe.chip}` : "",
        probe.fw ? `- 探针固件：${probe.fw}` : "",
        `- 本次扫描：已确认在线${lastSeenText(probe.lastSeen) ? `（${lastSeenText(probe.lastSeen)}）` : ""}`
      ]
        .filter(Boolean)
        .join("\n")
    );
    item.iconPath = new vscode.ThemeIcon(sameProbe(probe, selected) ? "check" : probe.kind === "usb" ? "usb" : "radio-tower");
    item.command = { command: "xrProbeBridge.selectProbe", title: "选择当前探针", arguments: [probe] };
    item.contextValue = "xrProbeBridge.onlineProbe";
    return item;
  }

  _offlineProbeItem(probe, selected) {
    const item = new vscode.TreeItem(probe.serial || probe.name || probe.endpoint, vscode.TreeItemCollapsibleState.None);
    item.id = `probe:history:${probe.kind}:${probe.endpoint}`;
    const details = [];
    if (probe.chip) details.push(probe.chip);
    if (probe.fw) details.push(`fw ${probe.fw}`);
    details.push(probe.endpoint);
    item.description = `本次未发现 · ${details.join(" · ")}`;
    const seen = lastSeenText(probe.lastSeen);
    item.tooltip = new vscode.MarkdownString(
      [
        "**历史/未验证地址 · 不代表已连接**",
        "",
        sameProbe(probe, selected) ? "这是上次选择的地址，但本次未确认在线，当前不能作为在线探针使用。" : "本次扫描没有确认这个地址在线，不能选择为当前探针。",
        "",
        `- 类型：${probe.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP"}`,
        `- 端点：\`${probe.endpoint}\``,
        probe.serial ? `- 序列号：\`${probe.serial}\`` : "",
        probe.chip ? `- 芯片：${probe.chip}` : "",
        probe.fw ? `- 探针固件：${probe.fw}` : "",
        seen ? `- 上次扫描确认在线：${seen}` : "- 上次扫描确认在线：没有记录",
        "- 可能原因：未上电/未连接、网络或 IP 改变、USB 已拔出，或探针被占用无法应答。"
      ]
        .filter(Boolean)
        .join("\n")
    );
    item.iconPath = new vscode.ThemeIcon(sameProbe(probe, selected) ? "history" : "circle-slash");
    item.contextValue = "xrProbeBridge.savedProbe";
    return item;
  }
}

module.exports = { ProbeTreeProvider, sameProbe };
