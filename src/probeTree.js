"use strict";

const vscode = require("vscode");

function sameProbe(a, b) {
  if (!a || !b) return false;
  return String(a.endpoint || "").toLowerCase() === String(b.endpoint || "").toLowerCase();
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
    const items = [];

    const status = new vscode.TreeItem(
      selected ? `当前：${selected.serial || selected.name || selected.endpoint}` : "尚未选择 XR 探针",
      vscode.TreeItemCollapsibleState.None
    );
    status.id = "status:current";
    status.description = selected ? selected.endpoint : "点击右侧刷新扫描，或手动添加地址";
    status.tooltip = new vscode.MarkdownString(
      selected
        ? [
            `**XR ProbeBridge**`,
            "",
            `当前探针：\`${selected.endpoint}\``,
            "",
            `序列号：${selected.serial || "未知"}`,
            "",
            `连接方式：${selected.kind === "usb" ? "USB" : "Wi‑Fi/TCP"}`,
            "",
            `官方集成：${state.integration?.summary || "未准备"}`
          ].join("\n")
        : [
            "**XR ProbeBridge**",
            "",
            "先扫描发现 XR 探针，或手动输入 `host:port`。",
            "",
            "提示：官方 EmberProbe 的“已连接调试器”不会列出 Wi‑Fi TCP 探针，这是正常的。"
          ].join("\n")
    );
    status.iconPath = new vscode.ThemeIcon(selected ? "radio-tower" : "circle-outline");
    if (selected) status.command = { command: "xrProbeBridge.selectProbe", title: "选择当前探针" };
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

    const probeGroup = new vscode.TreeItem(
      `已知 XR 探针 (${probes.length})`,
      vscode.TreeItemCollapsibleState.Expanded
    );
    probeGroup.id = "group:probes";
    probeGroup.iconPath = new vscode.ThemeIcon("broadcast");
    probeGroup.children = probes.length
      ? probes.map((probe) => this._probeItem(probe, selected))
      : [action("no-probes", "暂无探针：点击「扫描 XR 探针」", "", "search", "xrProbeBridge.scanProbes")];
    items.push(probeGroup);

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

  _probeItem(probe, selected) {
    const item = new vscode.TreeItem(probe.serial || probe.name || probe.endpoint, vscode.TreeItemCollapsibleState.None);
    item.id = `probe:${probe.kind}:${probe.endpoint}`;
    const details = [];
    if (probe.chip) details.push(probe.chip);
    if (probe.fw) details.push(`fw ${probe.fw}`);
    details.push(probe.endpoint);
    item.description = details.join(" · ");
    item.tooltip = new vscode.MarkdownString(
      [
        sameProbe(probe, selected) ? "**当前探针**" : "点击设为当前探针",
        "",
        `- 类型：${probe.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP"}`,
        `- 端点：\`${probe.endpoint}\``,
        probe.serial ? `- 序列号：\`${probe.serial}\`` : "",
        probe.chip ? `- 芯片：${probe.chip}` : "",
        probe.fw ? `- 探针固件：${probe.fw}` : "",
        probe.manual ? "- 来源：手动添加" : ""
      ]
        .filter(Boolean)
        .join("\n")
    );
    item.iconPath = new vscode.ThemeIcon(sameProbe(probe, selected) ? "check" : probe.kind === "usb" ? "usb" : "radio-tower");
    item.command = { command: "xrProbeBridge.selectProbe", title: "选择当前探针", arguments: [probe] };
    item.contextValue = "xrProbeBridge.probe";
    return item;
  }
}

module.exports = { ProbeTreeProvider, sameProbe };
