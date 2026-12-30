"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

const { parseTcpEndpoint, toXrdapSpec } = require("./core/endpoint");
const { XrProbeTcpClient } = require("./core/protocol");
const { scanProbes, scanUsb, listSerialPorts, sanitizeProbe, dedupeProbes } = require("./core/discovery");
const {
  INTERFACE_NAME,
  STM32G4_TARGET,
  buildFlashArgs,
  findOfficialRuntime,
  installManagedRuntime,
  inspectManagedRuntime,
  listTargetConfigs,
  managedRuntimeStatus,
  prepareManagedFiles,
  prepareManagedTarget,
  safeTargetFile
} = require("./core/openocd");
const { ESP_PROBE_CHIPS, SERIAL_PORT_RE, buildEsptoolFlashArgs } = require("./core/esptool");
const { runProcess } = require("./core/process");
const { XrProbeUsbWifi } = require("./core/usbWifi");
const { ProbeWebviewProvider } = require("./probeWebview");

const OFFICIAL_EXTENSION_ID = "bakesheep.emberprobe";
const OFFICIAL_SECTION = "emberprobe";
const STATE = Object.freeze({
  probes: "xrProbeBridge.knownProbes",
  selected: "xrProbeBridge.selectedProbe",
  target: "xrProbeBridge.target",
  firmware: "xrProbeBridge.lastFirmware",
  integrationBackup: "xrProbeBridge.officialBackup"
});

function timestamp() {
  return new Date().toISOString();
}

function errorMessage(error) {
  if (!error) return "未知错误";
  return String(error.message || error).replace(/\s+/g, " ").trim().slice(0, 1500);
}

function sameFilePath(a, b) {
  if (!a || !b) return false;
  const left = path.resolve(String(a));
  const right = path.resolve(String(b));
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

class XrProbeBridgeExtension {
  constructor(context, output, options = {}) {
    this.context = context;
    this.output = output;
    this.busy = false;
    this._autoConnect = options.autoConnect !== false;
    this._operationToken = 0;
    this._scanEpoch = 0;
    this._activity = null;
    this._discover = (options) => scanProbes(options);
    // Connectivity is deliberately session-only. Persisted addresses are
    // history/candidates, never evidence that a probe is online right now.
    this._liveProbeKeys = new Set();
    this._lastScanAt = null;
    this.provider = new ProbeWebviewProvider({
      getState: () => this.uiState(),
      extensionUri: context.extensionUri,
      executeCommand: (command, args = []) => vscode.commands.executeCommand(command, ...args),
      resetActivity: () => this.resetActivity()
    });
  }

  log(message) {
    this.output.appendLine(`[${timestamp()}] ${message}`);
  }

  register() {
    const context = this.context;
    context.subscriptions.push(this.provider);
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider("xrProbeBridge.main", this.provider)
    );
    const commands = {
      "xrProbeBridge.scanProbes": () => this.scanProbes(),
      "xrProbeBridge.addProbe": () => this.addProbe(),
      "xrProbeBridge.selectProbe": (arg) => this.selectProbe(arg),
      "xrProbeBridge.prepareOfficial": () => this.prepareOfficial(),
      "xrProbeBridge.restoreOfficial": () => this.restoreOfficial(),
      "xrProbeBridge.wifiStatus": () => this.wifiStatus(),
      "xrProbeBridge.wifiConfigure": () => this.wifiConfigure(),
      "xrProbeBridge.wifiClear": () => this.wifiClear(),
      "xrProbeBridge.flashTarget": () => this.flashTarget(),
      "xrProbeBridge.flashProbeFirmware": () => this.flashProbeFirmware()
    };
    for (const [id, handler] of Object.entries(commands)) {
      context.subscriptions.push(
        vscode.commands.registerCommand(id, (...args) => this.runCommand(id, () => handler(...args)))
      );
    }
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(OFFICIAL_SECTION) || event.affectsConfiguration("xrProbeBridge")) {
          this.provider.refresh();
        }
      })
    );
    this.log(`XR ProbeBridge v${context.extension?.packageJSON?.version || "?"} 已激活。`);
    this.provider.refresh();
    if (this._autoConnect) {
      // Do not block activation. The webview receives an immediate activity
      // state and the first probe we verify is kept as the reconnect target.
      setImmediate(() => void this._autoConnectOnActivation());
    }
  }

  async runCommand(id, handler) {
    if (this.busy) {
      void vscode.window.showWarningMessage("XR ProbeBridge 正在执行上一项操作，请等待其完成。");
      return undefined;
    }
    const operation = ++this._operationToken;
    this.busy = true;
    try {
      return await handler();
    } catch (error) {
      const message = errorMessage(error);
      this.output.appendLine(`[${timestamp()}] ERROR [${id}] ${message}`);
      let hint = "";
      const code = error && error.code;
      if (code === "ECONNREFUSED") hint = " 请确认探针已上电并与电脑在同一网络。";
      if (code === "XR_CANCELED") hint = "";
      if (/超时|ETIMEDOUT/.test(message)) hint = " XR 探针同一时间只接受一个客户端；请先停止 EmberProbe 采样/调试、旧窗口或其它调试工具。";
      void vscode.window.showErrorMessage(`XR ProbeBridge: ${message}${hint}`);
      return undefined;
    } finally {
      if (this._operationToken === operation) {
        this.busy = false;
        this._activity = null;
        this.provider.refresh();
      }
    }
  }

  _knownProbes() {
    const raw = this.context.workspaceState.get(STATE.probes, []);
    return Array.isArray(raw) ? raw.map(sanitizeProbe).filter(Boolean) : [];
  }

  _probeKey(probe) {
    return String(probe?.endpoint || "").toLowerCase();
  }

  _isProbeLive(probe) {
    return Boolean(probe && this._liveProbeKeys.has(this._probeKey(probe)));
  }

  _selectedProbe() {
    return sanitizeProbe(this.context.workspaceState.get(STATE.selected, null));
  }

  _managedRoot() {
    return path.join(this.context.globalStorageUri.fsPath, "openocd");
  }

  _integrationState(selected, selectedIsOnline = this._isProbeLive(selected)) {
    if (!selected) return { level: "info", summary: "未准备：先选择探针" };
    const config = vscode.workspace.getConfiguration(OFFICIAL_SECTION);
    const backend = String(config.get("backend", "openocd") || "openocd");
    const openocdPath = String(config.get("openocdPath", "openocd") || "openocd");
    const spec = String(config.get("xrdap.spec", "") || "").trim();
    const runtime = inspectManagedRuntime(this._managedRoot());
    if (selected.kind === "usb") {
      return selectedIsOnline
        ? { level: "info", summary: "USB：当前在线；自动准备待验证" }
        : { level: "warning", summary: "USB 历史条目：本次未发现在线" };
    }
    let expectedSpec = "";
    try {
      expectedSpec = toXrdapSpec(selected);
    } catch {
      return { level: "warning", summary: "探针地址无效" };
    }
    if (!runtime.installed) return { level: "info", summary: "未准备：尚无助手管理的 OpenOCD" };
    if (backend !== "openocd") return { level: "warning", summary: `官方硬件后端当前为 ${backend}` };
    if (!openocdPath || openocdPath === "openocd" || !sameFilePath(openocdPath, runtime.executable)) {
      return { level: "warning", summary: "未指向 XR ProbeBridge 管理的 OpenOCD" };
    }
    if (spec !== expectedSpec) return { level: "warning", summary: "官方 xrdap.spec 与当前探针不一致" };
    const officialRuntime = findOfficialRuntime();
    if (officialRuntime) {
      const freshness = managedRuntimeStatus(officialRuntime.root, this._managedRoot());
      if (freshness.updateAvailable) {
        return { level: "warning", summary: "官方 EmberProbe 的 OpenOCD 已更新，请重新准备官方集成以刷新托管副本" };
      }
    }
    // The official extension detects the MCU target itself. XR ProbeBridge
    // only prepares the managed OpenOCD scripts (including the STM32G4 AP fix).
    if (!runtime.g4Patched) return { level: "warning", summary: "STM32G4 目标缺少 AP 修正，请重新准备官方集成" };
    if (!selectedIsOnline) {
      return { level: "warning", summary: "设置已准备，但所选探针当前未确认在线" };
    }
    return { level: "ok", summary: "已准备：官方侧栏请选 xr-openocd.cfg" };
  }

  uiState() {
    const selected = this._selectedProbe();
    const selectedView = selected ? { ...selected, online: this._isProbeLive(selected) } : null;
    const probes = this._knownProbes().map((probe) => ({ ...probe, online: this._isProbeLive(probe) }));
    return {
      selected: selectedView,
      probes,
      hasScanned: this._lastScanAt !== null,
      lastScanAt: this._lastScanAt,
      activity: this._activity ? { ...this._activity } : null,
      integration: this._integrationState(selectedView, selectedView?.online === true)
    };
  }

  _requireSelection() {
    const selected = this._selectedProbe();
    if (!selected) throw new Error("尚未选择 XR 探针。请先扫描并选择，或手动添加地址。");
    if (!this._isProbeLive(selected)) {
      throw new Error("当前没有已确认在线的 XR 探针。请连接探针并点击「扫描 XR 探针」，然后选择在线列表中的探针。");
    }
    return selected;
  }

  _requireUsbProbe() {
    const probe = this._requireSelection();
    if (probe.kind !== "usb") {
      throw new Error("查询、配置、清除 Wi‑Fi 仅支持通过 USB 连接的 XR 探针。请插入 USB 并扫描，选择在线 USB 探针后再试。");
    }
    if (!probe.serial) throw new Error("USB 探针缺少序列号，无法定位其 USB 设备接口。请重新插拔 USB 并扫描。");
    return probe;
  }

  _withUsbWifi(probe, callback) {
    return callback(new XrProbeUsbWifi({ serial: probe.serial }));
  }

  _forgetLiveProbe(probe) {
    this._liveProbeKeys.delete(this._probeKey(probe));
    this.provider.refresh();
  }

  _tcpProbe(probe) {
    if (!probe || probe.kind === "usb" || !probe.endpoint || probe.endpoint === "usb") {
      throw new Error("此操作需要 Wi-Fi/TCP 连接的 XR 探针；USB 路径尚未在本版本验证。");
    }
    return parseTcpEndpoint(probe.endpoint);
  }

  async _withTcpClient(probe, callback) {
    const endpoint = this._tcpProbe(probe);
    const client = new XrProbeTcpClient({ host: endpoint.host, port: endpoint.port, timeoutMs: 4500 });
    try {
      await client.connect();
      return await callback(client);
    } catch (error) {
      if (error && error.code === "ECONNREFUSED") {
        throw Object.assign(new Error(`无法连接 XR 探针 ${endpoint.endpoint}。请检查探针供电、网络与地址。`), { code: "ECONNREFUSED" });
      }
      if (/超时|timed out/i.test(errorMessage(error))) {
        throw Object.assign(
          new Error(`XR 探针 ${endpoint.endpoint} 响应超时。请先停止 EmberProbe 的采样/调试、旧窗口或其它占用者后重试。`),
          { code: "XR_TIMEOUT" }
        );
      }
      throw error;
    } finally {
      client.close();
    }
  }

  _lastRecentProbe() {
    const selected = this._selectedProbe();
    if (selected) return selected;
    const stored = this._knownProbes();
    stored.sort((a, b) => (Date.parse(b.lastSeen || "") || 0) - (Date.parse(a.lastSeen || "") || 0));
    return stored[0] || null;
  }

  /**
   * Try the most recently selected/saved probe once after a window reload.
   * Wi-Fi is verified by opening the TCP client and issuing a read-only
   * DAP_Info request; USB is verified against the present PnP inventory.
   */
  async _verifyLastProbe(probe) {
    if (!probe) return null;
    const seenAt = new Date().toISOString();
    if (probe.kind === "usb") {
      const devices = await scanUsb();
      const wanted = String(probe.serial || "").toUpperCase();
      const hit = devices.find((device) => {
        if (!wanted) return true;
        return String(device.serial || "").toUpperCase() === wanted;
      });
      return hit ? sanitizeProbe({ ...probe, ...hit, lastSeen: seenAt }) : null;
    }
    const endpoint = parseTcpEndpoint(probe.endpoint);
    const client = new XrProbeTcpClient({ host: endpoint.host, port: endpoint.port, timeoutMs: 1600 });
    try {
      await client.connect();
      await client.dapInfo(1);
      return sanitizeProbe({ ...probe, host: endpoint.host, port: endpoint.port, endpoint: endpoint.endpoint, lastSeen: seenAt });
    } catch {
      return null;
    } finally {
      client.close();
    }
  }

  async _acceptConnectedProbe(probe, connectedAt) {
    const verified = sanitizeProbe({ ...probe, lastSeen: connectedAt });
    if (!verified) return;
    // A successful connection replaces every older record. The verified probe
    // becomes the single fast-reconnect target for the next window reload.
    await this.context.workspaceState.update(STATE.probes, [verified]);
    await this.context.workspaceState.update(STATE.selected, verified);
    this._liveProbeKeys = new Set([this._probeKey(verified)]);
    this._lastScanAt = connectedAt;
    this.log(
      `自动连接成功：${verified.serial || verified.name || verified.endpoint}（${verified.kind} ${verified.endpoint}）；已清理其它历史记录，仅保留当前连接。`
    );
  }

  resetActivity() {
    if (!this._activity) return;
    this._operationToken += 1;
    this._scanEpoch += 1;
    this.busy = false;
    this._activity = null;
    this.provider.refresh();
    this.log("已重置当前扫描；旧扫描结果将被忽略。");
  }

  async _autoConnectOnActivation() {
    if (this.busy || !this._autoConnect) return;
    const operation = ++this._operationToken;
    this.busy = true;
    const epoch = ++this._scanEpoch;
    try {
      const recent = this._lastRecentProbe();
      if (recent) {
        this._activity = {
          kind: "connecting",
          message: `正在连接上次探针 ${recent.serial || recent.name || recent.endpoint}…`,
          startedAt: Date.now()
        };
        this.provider.refresh();
        let verified = null;
        try {
          verified = await this._verifyLastProbe(recent);
        } catch (error) {
          this.log(`自动连接上次探针异常：${errorMessage(error)}`);
        }
        if (this._scanEpoch !== epoch) return;
        if (verified) {
          await this._acceptConnectedProbe(verified, new Date().toISOString());
          return;
        }
        this.log(`自动连接上次探针失败：${recent.kind} ${recent.endpoint}；继续扫描。`);
      } else {
        this.log("没有上次探针记录，开始自动扫描。");
      }
      await this.scanProbes({ automatic: true, epoch });
    } catch (error) {
      this.log(`自动连接/扫描异常：${errorMessage(error)}`);
    } finally {
      if (this._operationToken === operation) {
        this.busy = false;
        this._activity = null;
        this.provider.refresh();
      }
    }
  }

  async scanProbes({ automatic = false, epoch } = {}) {
    const scanEpoch = epoch === undefined ? ++this._scanEpoch : epoch;
    this._activity = {
      kind: "scanning",
      message: "正在扫描 USB 和局域网 XR 探针…",
      startedAt: Date.now()
    };
    this.provider.refresh();
    try {
      const discovered = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "XR ProbeBridge：扫描 mDNS 与 USB…" },
        () => this._discover({ timeoutMs: 2500 })
      );
      if (this._scanEpoch !== scanEpoch) {
        this.log("扫描已重置，忽略已完成的旧结果。");
        return false;
      }
      const scannedAt = new Date().toISOString();
      const live = discovered
        .map((probe) => sanitizeProbe(probe))
        .filter(Boolean)
        .map((probe) => sanitizeProbe({ ...probe, lastSeen: scannedAt }))
        .filter(Boolean);
      this._lastScanAt = scannedAt;
      this._liveProbeKeys = new Set(live.map((probe) => this._probeKey(probe)));
      const wifiCount = live.filter((probe) => probe.kind !== "usb").length;
      const usbCount = live.filter((probe) => probe.kind === "usb").length;
      if (live.length) {
        // Keep only the connections actually identified by this successful
        // scan. Other historical records are deleted permanently.
        await this.context.workspaceState.update(STATE.probes, live);
        const previous = this._selectedProbe();
        let current = previous ? live.find((probe) => this._probeKey(probe) === this._probeKey(previous)) : null;
        if (!current) current = live[0];
        if (current) await this.context.workspaceState.update(STATE.selected, current);
        if (previous && current && this._probeKey(previous) !== this._probeKey(current)) {
          this.log(`上次探针 ${previous.endpoint} 本次未发现；已切换到当前在线探针 ${current.endpoint}。`);
        }
        this.log(
          `扫描成功：在线 Wi‑Fi/TCP ${wifiCount} 个，USB ${usbCount} 个；已清理其它历史记录，仅保留当前识别的 ${live.length} 个连接。`
        );
        for (const probe of live) this.log(`  - [在线] ${probe.kind} ${probe.endpoint} ${probe.serial || ""}`.trimEnd());
        this.provider.refresh();
        void vscode.window.showInformationMessage(
          `XR ProbeBridge：连接成功，发现在线探针 ${live.length} 个（Wi‑Fi ${wifiCount}，USB ${usbCount}）。`
        );
        return true;
      }
      this.log("扫描未发现在线 XR 探针；未更新历史记录（本版本不显示历史）。");
      this.provider.refresh();
      void vscode.window.showWarningMessage("XR ProbeBridge：未发现在线 XR 探针。请检查供电、网络或 USB 后重新扫描。");
      return false;
    } finally {
      if (this._scanEpoch === scanEpoch) {
        this._activity = null;
        this.provider.refresh();
      }
    }
  }

  async addProbe() {
    const value = await vscode.window.showInputBox({
      title: "XR ProbeBridge：添加 Wi‑Fi/TCP 探针",
      prompt: "输入 host:port（默认端口 3241），例如 192.168.1.50:3241 或 xrdap-xxxxxx.local:3241",
      placeHolder: "192.168.1.50:3241",
      ignoreFocusOut: true,
      validateInput: (text) => {
        try {
          parseTcpEndpoint(text);
          return null;
        } catch (error) {
          return errorMessage(error);
        }
      }
    });
    if (value === undefined) return;
    const endpoint = parseTcpEndpoint(value);
    const manual = sanitizeProbe({
      kind: "wifi",
      name: endpoint.host,
      host: endpoint.host,
      port: endpoint.port,
      endpoint: endpoint.endpoint,
      detail: "手动添加",
      manual: true
    });
    const probes = dedupeProbes([...this._knownProbes(), manual]);
    await this.context.workspaceState.update(STATE.probes, probes);
    this.log(`已保存手动探针地址（未验证在线）：${manual.endpoint}`);
    this.provider.refresh();
    void vscode.window.showInformationMessage(
      `XR ProbeBridge：已保存地址 ${manual.endpoint}。它尚未验证在线；连接探针并扫描确认后再选择。`
    );
  }

  async selectProbe(arg) {
    if (arg && typeof arg === "object" && arg.endpoint) {
      const chosen = sanitizeProbe(arg);
      if (!chosen) return;
      if (!this._isProbeLive(chosen)) {
        void vscode.window.showWarningMessage(
          `XR ProbeBridge：${chosen.endpoint} 是历史/未验证地址，本次扫描未发现在线，不能设为当前探针。请连接后重新扫描。`
        );
        return;
      }
      await this.context.workspaceState.update(STATE.selected, chosen);
      this.log(`已选择探针：${chosen.endpoint}。`);
      this.provider.refresh();
      return;
    }
    const probes = this._knownProbes().filter((probe) => this._isProbeLive(probe));
    if (!probes.length) {
      // Non-modal notifications stay pending until clicked or dismissed. Never
      // await one inside a command, otherwise the busy lock can be held forever.
      void vscode.window.showWarningMessage("当前没有在线的 XR 探针。请连接探针后扫描。", "扫描 XR 探针").then((choice) => {
        if (choice) void vscode.commands.executeCommand("xrProbeBridge.scanProbes");
      });
      return;
    }
    let chosen;
    if (probes.length === 1) chosen = probes[0];
    else {
      const picked = await vscode.window.showQuickPick(
        probes.map((probe) => ({
          label: probe.serial || probe.name || probe.endpoint,
          description: `在线 · ${probe.endpoint}${probe.chip ? ` · ${probe.chip}` : ""}${probe.fw ? ` · fw ${probe.fw}` : ""}`,
          detail: probe.kind === "usb" ? "USB CMSIS‑DAP" : "Wi‑Fi/TCP XR-DAP",
          probe
        })),
        { placeHolder: "选择当前在线的 XR 探针", matchOnDescription: true }
      );
      if (!picked) return;
      chosen = sanitizeProbe(picked.probe);
    }
    if (!chosen) return;
    await this.context.workspaceState.update(STATE.selected, chosen);
    this.log(`已选择探针：${chosen.endpoint}。`);
    this.provider.refresh();
  }

  async _ensureManagedRuntime({ refresh = false } = {}) {
    const managedRoot = this._managedRoot();
    let runtime = inspectManagedRuntime(managedRoot);
    const officialInstalled = Boolean(vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID));
    const source = officialInstalled ? findOfficialRuntime() : null;
    if (runtime.installed) {
      if (!refresh || !source) return runtime;
      const freshness = managedRuntimeStatus(source.root, managedRoot);
      if (!freshness.updateAvailable) return runtime;
      const oldLabel = runtime.buildId || runtime.openocdRevision || "未知构建";
      const newLabel = freshness.source.buildId || freshness.source.openocdRevision || "新版本";
      this.log(`检测到官方 OpenOCD 已更新（托管 ${oldLabel} → 官方 ${newLabel}）；正在刷新托管副本…`);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "XR ProbeBridge：刷新助手自己的 OpenOCD…" },
        () => installManagedRuntime(source.root, managedRoot, { refresh: true })
      );
      runtime = inspectManagedRuntime(managedRoot);
      if (!runtime.installed) throw new Error("刷新后的 OpenOCD 副本不完整。");
      this.log(`托管 OpenOCD 已刷新：buildId=${runtime.buildId || "未知"}，OpenOCD revision=${runtime.openocdRevision || "未知"}。`);
      return runtime;
    }
    if (!officialInstalled) {
      throw new Error("未检测到官方 EmberProbe 扩展。请先安装 EmberProbe，或者保留已有官方 OpenOCD 后再重试。");
    }
    if (!source) {
      throw new Error("未找到官方 EmberProbe 已解压的内置 OpenOCD。请先在官方侧栏完成一次“检查 OpenOCD 环境/自动检测”，再重试。");
    }
    this.log(`正在复制官方 OpenOCD 到 XR ProbeBridge 自己的目录（只读源）：${source.root}`);
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "XR ProbeBridge：准备助手自己的 OpenOCD…" },
      () => installManagedRuntime(source.root, managedRoot)
    );
    runtime = inspectManagedRuntime(managedRoot);
    if (!runtime.installed) throw new Error("OpenOCD 副本安装失败。");
    this.log(`OpenOCD 副本已就绪：${runtime.root}；buildId=${runtime.buildId || "未知"}，OpenOCD revision=${runtime.openocdRevision || "未知"}。`);
    return runtime;
  }

  async chooseTarget() {
    const runtime = await this._ensureManagedRuntime();
    const targets = listTargetConfigs(runtime.scriptsRoot);
    if (!targets.length) throw new Error("XR ProbeBridge 的 OpenOCD 副本里没有 target/*.cfg。");
    const current = String(this.context.workspaceState.get(STATE.target, "") || "");
    const picked = await vscode.window.showQuickPick(
      targets.map((target) => ({
        label: target,
        description: target === current ? "当前" : target === STM32G4_TARGET ? "已适配 STM32G4 AP 探测" : "",
        picked: target === current
      })),
      { placeHolder: "选择 OpenOCD MCU 目标配置（例如 stm32g4x.cfg）", matchOnValue: true, matchOnDescription: true }
    );
    if (!picked) return;
    await this.context.workspaceState.update(STATE.target, picked.label);
    this.log(`已选择 OpenOCD MCU 目标：${picked.label}`);
    this.provider.refresh();
  }

  async prepareOfficial() {
    this._assertTrusted();
    const current = this._selectedProbe();
    if (!current || !this._isProbeLive(current)) {
      await this.selectProbe();
      const chosen = this._selectedProbe();
      if (!chosen || !this._isProbeLive(chosen)) return;
    }
    const probe = this._requireSelection();
    if (probe.kind === "usb") {
      throw new Error("本版本仅自动准备 Wi‑Fi/TCP 探针的官方集成；USB 模式请先使用官方原生 USB 探测，自动准备仍待实机验证。");
    }
    const endpoint = parseTcpEndpoint(probe.endpoint);
    const approved = await vscode.window.showWarningMessage(
      "准备官方 EmberProbe 的 XR 直连集成？",
      {
        modal: true,
        detail: [
          `探针：${probe.serial || probe.name || endpoint.endpoint}`,
          `端点：${endpoint.endpoint}`,
          "",
          "将执行：",
          "1. 把官方已安装的 OpenOCD 复制到 XR ProbeBridge 自己的存储目录（官方文件只读，不修改）。若官方更新后托管副本已过旧，会在这里安全替换并重新生成接口与 G4 修正。",
          "2. 在助手副本里生成直连 xr-openocd.cfg，并为 STM32G4 补 -ap-num 0。",
          "3. 写入当前工作区的公开设置：emberprobe.backend、openocdPath、xrdap.spec。",
          "4. MCU 目标由官方 EmberProbe 自动检测，XR ProbeBridge 不要求手动选择目标。",
          "5. 首次仍需你在官方 EmberProbe 侧栏手动选择 xr-openocd.cfg。",
          "",
          "继续前请先停止官方采样/调试，否则旧托管副本可能被占用而无法刷新。"
        ].join("\n")
      },
      "继续准备"
    );
    if (!approved) return;
    const runtime = await this._ensureManagedRuntime({ refresh: true });
    const assets = await prepareManagedFiles(runtime, {
      host: endpoint.host,
      port: endpoint.port,
      // Official EmberProbe auto-detects the MCU target. Always prepare the
      // known STM32G4 AP correction in our managed OpenOCD copy without asking
      // the user to choose a target.
      targetFile: STM32G4_TARGET,
      log: (line) => this.log(line)
    });
    const config = vscode.workspace.getConfiguration(OFFICIAL_SECTION);
    let backup = this.context.workspaceState.get(STATE.integrationBackup, undefined);
    if (!backup) {
      backup = {};
      for (const key of ["backend", "openocdPath", "xrdap.spec"]) {
        const inspected = config.inspect(key);
        backup[key] = inspected && inspected.workspaceValue !== undefined ? inspected.workspaceValue : null;
      }
      await this.context.workspaceState.update(STATE.integrationBackup, backup);
    }
    await config.update("backend", "openocd", vscode.ConfigurationTarget.Workspace);
    await config.update("openocdPath", runtime.executable, vscode.ConfigurationTarget.Workspace);
    await config.update("xrdap.spec", toXrdapSpec(probe), vscode.ConfigurationTarget.Workspace);
    this.log(`官方集成设置已写入：backend=openocd, openocdPath=${runtime.executable}, xrdap.spec=${toXrdapSpec(probe)}`);
    this.log(`接口配置：${assets.interfacePath}；AP 修正：${JSON.stringify(assets.apPatch)}`);
    this.output.show(true);
    void vscode.window.showInformationMessage(
      `XR ProbeBridge 已准备官方集成。请在官方 EmberProbe 侧栏手动选择调试器 xr-openocd.cfg；若采样，请确认左上角显示 XR-DAP，而不是 OpenOCD。若官方仍使用旧 OpenOCD 或无法开始采样，请重新加载窗口。`,
      "打开 EmberProbe",
      "重新加载窗口"
    ).then(async (choice) => {
      if (!choice) return;
      try {
        if (choice === "重新加载窗口") {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        } else {
          await vscode.commands.executeCommand("workbench.view.extension.mcu-vscode-container");
        }
      } catch {
        /* The official container id can change; the information message still gives the steps. */
      }
    });
    this.provider.refresh();
  }

  async restoreOfficial() {
    const backup = this.context.workspaceState.get(STATE.integrationBackup, undefined);
    if (!backup) {
      void vscode.window.showInformationMessage("XR ProbeBridge：没有保存需要恢复的官方集成设置。");
      return;
    }
    const approved = await vscode.window.showWarningMessage(
      "撤销 XR ProbeBridge 写入的官方 EmberProbe 设置？",
      { modal: true, detail: "将恢复第一次执行「准备官方 EmberProbe 集成」前的工作区设置：backend、openocdPath、xrdap.spec。助手自己的 OpenOCD 副本会保留。" },
      "恢复原设置"
    );
    if (!approved) return;
    const config = vscode.workspace.getConfiguration(OFFICIAL_SECTION);
    for (const key of ["backend", "openocdPath", "xrdap.spec"]) {
      const value = backup[key] === null || backup[key] === undefined ? undefined : backup[key];
      await config.update(key, value, vscode.ConfigurationTarget.Workspace);
    }
    await this.context.workspaceState.update(STATE.integrationBackup, undefined);
    this.log("已恢复官方 EmberProbe 的原始公开设置。");
    this.provider.refresh();
    void vscode.window.showInformationMessage("XR ProbeBridge：已恢复官方集成前的设置。");
  }

  _assertTrusted() {
    if (!vscode.workspace.isTrusted) throw new Error("当前工作区未受信任；XR ProbeBridge 的烧录、固件升级和设置修改已禁用。");
  }

  async wifiStatus() {
    const probe = this._requireUsbProbe();
    const status = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "XR ProbeBridge：通过 USB 查询探针 Wi‑Fi…" },
      () => this._withUsbWifi(probe, (client) => client.wifiQuery())
    );
    const rssiText = status.rssi === null || status.rssi === undefined ? "未知" : `${status.rssi} dBm`;
    this.log(`Wi‑Fi 状态（USB CMSIS‑DAP 0x86）：connected=${status.connected}, started=${status.started}, ssid=${JSON.stringify(status.ssid)}, ip=${status.ip}, rssi=${rssiText}`);
    const label = status.connected ? "已连接" : status.started ? "正在连接" : "未连接";
    void vscode.window.showInformationMessage(
      `XR Wi‑Fi（USB）：${label} · SSID「${status.ssid || "（空）"}」 · IP ${status.ip || "-"} · ${rssiText}`
    );
    return status;
  }

  async wifiConfigure() {
    const probe = this._requireUsbProbe();
    let current = null;
    try {
      current = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "XR ProbeBridge：通过 USB 读取探针 Wi‑Fi 状态…" },
        () => this._withUsbWifi(probe, (client) => client.wifiQuery())
      );
    } catch (error) {
      this.log(`读取当前 Wi‑Fi 状态失败，仍可手动输入新配置：${errorMessage(error)}`);
    }
    const ssid = await vscode.window.showInputBox({
      title: "XR ProbeBridge：配置探针 Wi‑Fi（1/2）",
      prompt: "要连接的热点名称（SSID，1–32 字节，2.4 GHz）",
      value: current?.ssid || "",
      ignoreFocusOut: true,
      validateInput: (value) => {
        const length = Buffer.byteLength(String(value || ""), "utf8");
        return length >= 1 && length <= 32 ? null : "SSID 必须是 1–32 字节";
      }
    });
    if (ssid === undefined) return;
    const password = await vscode.window.showInputBox({
      title: "XR ProbeBridge：配置探针 Wi‑Fi（2/2）",
      prompt: "WPA2 密码（8–63 字节）；开放网络请留空。密码只写入探针，不保存到磁盘或日志。",
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => {
        const length = Buffer.byteLength(String(value || ""), "utf8");
        return length === 0 || (length >= 8 && length <= 63) ? null : "密码必须为空（开放网络）或 8–63 字节";
      }
    });
    if (password === undefined) return;
    const approved = await vscode.window.showWarningMessage(
      "写入 XR 探针的 Wi‑Fi 配置？",
      {
        modal: true,
        detail: `USB 探针：${probe.serial || probe.name}\nSSID：${ssid}\n\n将通过 USB 的 CMSIS‑DAP 厂商命令 0x86 把热点参数写入探针。探针随后重启 Wi‑Fi，USB 连接也可能短暂断开。\n密码只写入探针，不保存到磁盘或日志。请先停止官方 EmberProbe 的采样/调试或其它探针客户端。`
      },
      "写入并重连"
    );
    if (!approved) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "XR ProbeBridge：通过 USB 写入探针 Wi‑Fi 配置…" },
      () => this._withUsbWifi(probe, (client) => client.wifiSave(ssid, password))
    );
    this._forgetLiveProbe(probe);
    this.log(`已通过 USB 写入 Wi‑Fi 配置：SSID=${JSON.stringify(ssid)}（密码未记录）。探针将重启网络，重新扫描后可恢复在线。`);
    void vscode.window.showInformationMessage("XR ProbeBridge：Wi‑Fi 配置已通过 USB 写入探针。探针会短暂重启网络并可能重新枚举 USB，之后重新扫描或按新地址连接。");
  }

  async wifiClear() {
    const probe = this._requireUsbProbe();
    const approved = await vscode.window.showWarningMessage(
      "清除 XR 探针保存的 Wi‑Fi 参数？",
      {
        modal: true,
        detail: `USB 探针：${probe.serial || probe.name}\n\n清除后探针会重启网络并失去当前 Wi‑Fi 连接，之后需要重新配网。请先确认备用连接方式。`
      },
      "清除并重启网络"
    );
    if (!approved) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "XR ProbeBridge：通过 USB 清除探针 Wi‑Fi 配置…" },
      () => this._withUsbWifi(probe, (client) => client.wifiClear())
    );
    this._forgetLiveProbe(probe);
    this.log("已通过 USB 清除 XR 探针保存的 Wi‑Fi 参数（探针将重启网络，重新扫描后可恢复在线）。");
    void vscode.window.showInformationMessage("XR ProbeBridge：已通过 USB 请求清除 Wi‑Fi 配置并重启网络。探针会短暂离线，请重新扫描。");
  }

  async _pickFirmwareFile() {
    const found = await vscode.workspace.findFiles("**/*.{elf,axf}", "**/{node_modules,.git,dist,out}/**", 200);
    const items = [];
    for (const uri of found) {
      let mtime = 0;
      try {
        mtime = (await fsp.stat(uri.fsPath)).mtimeMs;
      } catch {
        /* ignore disappearing files */
      }
      items.push({
        label: path.basename(uri.fsPath),
        description: vscode.workspace.asRelativePath(uri),
        detail: uri.fsPath,
        mtime,
        fsPath: uri.fsPath
      });
    }
    items.sort((a, b) => b.mtime - a.mtime);
    const browse = { label: "$(folder-opened) 浏览其它固件…", description: "选择 ELF/AXF 文件", browse: true };
    let chosen;
    if (items.length) {
      chosen = await vscode.window.showQuickPick([...items, browse], {
        placeHolder: "选择要烧录到目标的 Debug ELF/AXF 固件",
        matchOnDescription: true
      });
    } else {
      chosen = browse;
    }
    if (!chosen) return undefined;
    let fsPath = chosen.fsPath;
    if (chosen.browse) {
      const selected = await vscode.window.showOpenDialog({
        title: "选择要烧录到目标的固件",
        canSelectMany: false,
        openLabel: "使用此固件",
        filters: { "ELF/AXF 固件": ["elf", "axf"] }
      });
      if (!selected || !selected[0]) return undefined;
      fsPath = selected[0].fsPath;
    }
    if (!fsPath || !fs.existsSync(fsPath)) throw new Error("选择的固件文件不存在。");
    await this.context.workspaceState.update(STATE.firmware, fsPath);
    return fsPath;
  }

  async flashTarget() {
    this._assertTrusted();
    const probe = this._requireSelection();
    const runtime = await this._ensureManagedRuntime();
    let target = String(this.context.workspaceState.get(STATE.target, "") || "");
    if (!target) {
      await this.chooseTarget();
      target = String(this.context.workspaceState.get(STATE.target, "") || "");
      if (!target) return;
    }
    const firmware = await this._pickFirmwareFile();
    if (!firmware) return;
    let args;
    let endpointLabel;
    if (probe.kind === "usb") {
      if (!probe.serial) throw new Error("USB 探针缺少序列号，无法指定 OpenOCD 的 CMSIS-DAP 设备。请重新插拔 USB 并扫描。");
      const usbInterface = path.join(runtime.scriptsRoot, "interface", "cmsis-dap.cfg");
      if (!fs.existsSync(usbInterface)) throw new Error("托管 OpenOCD 缺少 interface/cmsis-dap.cfg；请重新准备官方集成刷新运行时。");
      await prepareManagedTarget(runtime, { targetFile: target, log: (line) => this.log(line) });
      endpointLabel = `USB · ${probe.serial}`;
      args = buildFlashArgs({
        scriptsRoot: runtime.scriptsRoot,
        interfaceFile: "cmsis-dap.cfg",
        targetFile: target,
        firmware,
        serial: probe.serial
      });
    } else {
      const endpoint = this._tcpProbe(probe);
      await prepareManagedFiles(runtime, {
        host: endpoint.host,
        port: endpoint.port,
        targetFile: target,
        log: (line) => this.log(line)
      });
      endpointLabel = endpoint.endpoint;
      args = buildFlashArgs({
        scriptsRoot: runtime.scriptsRoot,
        interfaceFile: INTERFACE_NAME,
        targetFile: target,
        firmware
      });
    }
    const approved = await vscode.window.showWarningMessage(
      "通过 XR ProbeBridge 自己的 OpenOCD 烧录目标 MCU？",
      {
        modal: true,
        detail: `探针：${probe.serial || probe.name}\n连接：${endpointLabel}\n目标：${target}\n固件：${firmware}\n\n将擦除、写入、读回校验并复位目标 MCU。\n请先停止 EmberProbe 采样/调试和其它探针客户端。`
      },
      "烧录并校验"
    );
    if (!approved) return;
    this.log(`[flash] ${runtime.executable} ${args.map((x) => JSON.stringify(x)).join(" ")}`);
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "XR ProbeBridge：正在通过 XR 烧录目标固件…", cancellable: true },
      async (progress, token) => {
        const result = await runProcess(runtime.executable, args, {
          cancellation: token,
          onOutput: (text) => {
            this.output.append(text);
            const last = text
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .pop();
            if (last) progress.report({ message: last.slice(0, 100) });
          }
        });
        this.log(`[flash] OpenOCD 退出码 ${result.code}。`);
      }
    );
    this.log(`XR 烧录（OpenOCD program + verify + reset，${probe.kind === "usb" ? "USB CMSIS-DAP" : "Wi‑Fi/TCP"}）成功。`);
    void vscode.window.showInformationMessage("XR ProbeBridge：烧录并校验成功，目标已复位。");
  }

  async _pickSerialPort() {
    const ports = await listSerialPorts();
    const manual = { label: "$(edit) 手动输入串口…", manual: true };
    let selectedPort;
    if (ports.length) {
      const picked = await vscode.window.showQuickPick(
        [...ports.map((port) => ({ label: port, description: "串口" })), manual],
        { placeHolder: "选择 XR 探针的 USB/串口（烧录探针固件使用）" }
      );
      if (!picked) return undefined;
      if (!picked.manual) selectedPort = picked.label;
    }
    if (selectedPort) return selectedPort;
    return vscode.window.showInputBox({
      title: "XR ProbeBridge：XR 探针串口",
      prompt: "输入串口名，例如 COM5（不是目标 STM32 的调试串口）",
      placeHolder: "COM5",
      ignoreFocusOut: true,
      validateInput: (text) => (SERIAL_PORT_RE.test(String(text || "").trim()) ? null : "串口名格式无效（例如 COM5 或 /dev/ttyUSB0）")
    });
  }

  async flashProbeFirmware() {
    this._assertTrusted();
    const port = await this._pickSerialPort();
    if (!port) return;
    const chipPick = await vscode.window.showQuickPick(
      ESP_PROBE_CHIPS.map((chip) => ({
        label: chip,
        description: chip === "esp32s3" ? "多数 XR-DAP-S3 / Lite 板" : ""
      })),
      { placeHolder: "选择 XR 探针本体使用的 ESP 芯片（不是目标 MCU）" }
    );
    if (!chipPick) return;
    const firmwarePick = await vscode.window.showOpenDialog({
      title: "选择 XR 探针的 ESP 固件 .bin（不是 STM32 目标固件）",
      canSelectMany: false,
      openLabel: "选择探针固件",
      filters: { "ESP 探针固件": ["bin"] }
    });
    if (!firmwarePick || !firmwarePick[0]) return;
    const baudPick = await vscode.window.showQuickPick(
      ["921600", "460800", "115200"].map((baud) => ({ label: baud, description: baud === "921600" ? "推荐" : "" })),
      { placeHolder: "选择烧录波特率" }
    );
    if (!baudPick) return;
    const python = String(vscode.workspace.getConfiguration("xrProbeBridge").get("pythonPath", "python") || "python").trim() || "python";
    const args = buildEsptoolFlashArgs({
      chip: chipPick.label,
      port: String(port).trim(),
      firmware: firmwarePick[0].fsPath,
      baud: Number(baudPick.label),
      offset: "0x0"
    });
    const approved = await vscode.window.showWarningMessage(
      "升级 XR 探针本体的 ESP 固件？",
      {
        modal: true,
        detail: `串口：${port}\n芯片：${chipPick.label}\n文件：${firmwarePick[0].fsPath}\n\n这是烧录 XR 探针自身，不是烧录 STM32 目标 MCU。\n请确认镜像与板型匹配并先断开采样/调试；错误镜像可能导致探针无法启动。\n此 esptool 流程尚未在本版本实机验证。`
      },
      "烧录探针固件"
    );
    if (!approved) return;
    this.log(`[probe-firmware] ${python} ${args.map((x) => JSON.stringify(x)).join(" ")}`);
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "XR ProbeBridge：正在烧录 XR 探针 ESP 固件…", cancellable: true },
      async (progress, token) => {
        const result = await runProcess(python, args, {
          cancellation: token,
          onOutput: (text) => {
            this.output.append(text);
            const last = text
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .pop();
            if (last) progress.report({ message: last.slice(0, 100) });
          }
        });
        this.log(`[probe-firmware] esptool 退出码 ${result.code}。`);
      }
    );
    this.log("XR 探针 ESP 固件烧录命令完成。");
    void vscode.window.showInformationMessage("XR ProbeBridge：探针固件烧录完成。等待探针重启后重新扫描。");
  }

}

function activate(context, options = {}) {
  const output = vscode.window.createOutputChannel("XR ProbeBridge");
  context.subscriptions.push(output);
  const bridge = new XrProbeBridgeExtension(context, output, options);
  bridge.register();
  return bridge;
}

function deactivate() {
  // All listeners and disposable resources are registered on context.subscriptions.
}

module.exports = { activate, deactivate, XrProbeBridgeExtension };
