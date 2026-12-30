"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const INTERFACE_NAME = "xr-openocd.cfg";
const STM32G4_TARGET = "stm32g4x.cfg";
const SUPPORTED_TCP_ONLY = true;
const BUILD_INFO_NAME = "BUILD-INFO.json";
const MANAGED_ORIGIN_NAME = ".xr-probe-bridge-origin.json";

/**
 * Render the OpenOCD interface used for a direct Wi-Fi/TCP XR probe connection.
 * There is intentionally no localhost proxy: EmberProbe 0.9.6's bundled OpenOCD
 * can connect to the probe's CMSIS-DAP TCP port directly.
 */
function renderXrInterface(host, port = 3241) {
  const safeHost = String(host || "").trim();
  if (!safeHost || /[\s\u0000-\u001f\u007f]/.test(safeHost)) throw new Error("OpenOCD TCP host 无效");
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) throw new Error("OpenOCD TCP port 无效");
  return [
    "adapter driver cmsis-dap",
    "cmsis-dap backend tcp",
    `cmsis-dap tcp host ${safeHost}`,
    `cmsis-dap tcp port ${numericPort}`,
    "cmsis-dap quirk on",
    "transport select swd",
    ""
  ].join("\n");
}

/**
 * Add an explicit AHB-AP number to a Cortex-M target creation line.
 * Only known target files are passed here; do not apply AP 0 to arbitrary MCUs.
 *
 * @param {string} text
 * @param {number} [apNumber]
 * @returns {{text: string, changed: boolean, found: boolean, alreadyPresent: boolean}}
 */
function ensureApNumber(text, apNumber = 0) {
  const source = String(text ?? "");
  const lineRe = /^[ \t]*target create\b[^\r\n]*\bcortex_m\b[^\r\n]*$/m;
  const match = lineRe.exec(source);
  if (!match) return { text: source, changed: false, found: false, alreadyPresent: false };
  if (/(?:^|\s)-ap-num(?:\s|$)/.test(match[0])) {
    return { text: source, changed: false, found: true, alreadyPresent: true };
  }
  const updated = source.slice(0, match.index) + `${match[0]} -ap-num ${apNumber}` + source.slice(match.index + match[0].length);
  return { text: updated, changed: true, found: true, alreadyPresent: false };
}

function supportsKnownApPatch(targetFile) {
  return path.basename(String(targetFile || "")).toLowerCase() === STM32G4_TARGET;
}

/**
 * Recursively list `.cfg` files relative to a root, using forward slashes.
 * @param {string} root
 * @param {string} [current]
 * @param {string[]} [output]
 */
function walkCfgFiles(root, current = root, output = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return output;
  }
  for (const entry of entries) {
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) walkCfgFiles(root, absolute, output);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".cfg")) {
      output.push(path.relative(root, absolute).split(path.sep).join("/"));
    }
  }
  return output;
}

function listTargetConfigs(scriptsRoot) {
  return walkCfgFiles(path.join(scriptsRoot, "target")).sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true, sensitivity: "base" })
  );
}

function scriptsRootForRuntime(runtimeRoot) {
  return path.join(runtimeRoot, "openocd", "scripts");
}

function executableForRuntime(runtimeRoot, platform = process.platform) {
  if (platform === "win32") return path.join(runtimeRoot, "bin", "openocd.exe");
  return path.join(runtimeRoot, "bin", "openocd");
}

function isRuntimeDirectory(runtimeRoot, platform = process.platform) {
  try {
    return (
      fs.statSync(executableForRuntime(runtimeRoot, platform)).isFile() &&
      fs.statSync(path.join(scriptsRootForRuntime(runtimeRoot), "target")).isDirectory() &&
      fs.statSync(path.join(scriptsRootForRuntime(runtimeRoot), "interface")).isDirectory()
    );
  } catch {
    return false;
  }
}

function defaultUserDataRoot({ platform = process.platform, env = process.env } = {}) {
  if (platform === "win32" && env.APPDATA) return path.join(env.APPDATA, "Code", "User");
  if (platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Code", "User");
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "Code", "User");
  return path.join(os.homedir(), ".config", "Code", "User");
}

/**
 * Official EmberProbe extracts its bundled OpenOCD into version-keyed runtime
 * directories in its globalStorage. These are only a source for XR ProbeBridge's
 * own stable copy; we never write to them.
 */
function officialRuntimeCandidates({ platform = process.platform, arch = process.arch, userDataRoot } = {}) {
  const root = path.join(userDataRoot || defaultUserDataRoot({ platform }), "globalStorage", "bakesheep.emberprobe", "emberprobe");
  const prefix = `openocd-${platform}-${arch}-`;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const candidate = path.join(root, entry.name);
    try {
      if (!isRuntimeDirectory(candidate, platform)) continue;
      candidates.push({ root: candidate, mtimeMs: fs.statSync(candidate).mtimeMs, runtimeKey: entry.name.slice(prefix.length) });
    } catch {
      /* ignore incomplete runtime directories */
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

/** Return the first valid OpenOCD runtime currently extracted by official EmberProbe. */
function findOfficialRuntime(options = {}) {
  return officialRuntimeCandidates(options)[0] || null;
}

/**
 * Identify an extracted official runtime. BUILD-INFO.json is written by the
 * official extension and changes when its bundled OpenOCD or target scripts
 * change. The raw-file fingerprint is a fallback for builds without a buildId.
 */
function runtimeIdentity(runtimeRoot) {
  let raw = "";
  let buildId = "";
  let openocdRevision = "";
  try {
    raw = fs.readFileSync(path.join(runtimeRoot, BUILD_INFO_NAME), "utf8");
    try {
      const info = JSON.parse(raw);
      buildId = String(info.buildId || "").trim();
      openocdRevision = String(info.identity?.openocdRevision || info.openocdRevision || "").trim();
    } catch {
      /* A fingerprint below still distinguishes a changed file. */
    }
  } catch {
    /* Development/builds without BUILD-INFO fall back to the source marker. */
  }
  let origin = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(runtimeRoot, MANAGED_ORIGIN_NAME), "utf8"));
    if (parsed && typeof parsed === "object") origin = parsed;
  } catch {
    /* Not a managed copy or an older copy without an origin marker. */
  }
  return {
    buildId,
    openocdRevision,
    fingerprint: raw ? crypto.createHash("sha256").update(raw).digest("hex") : "",
    sourceKey: String(origin?.sourceRootName || path.basename(runtimeRoot))
  };
}

/**
 * Decide whether our stable managed copy should be replaced by the runtime
 * currently extracted by official EmberProbe. BUILD-INFO is authoritative;
 * filesystem timestamps are deliberately not used as evidence of a new build.
 */
function managedRuntimeStatus(officialRoot, managedRoot, { platform = process.platform } = {}) {
  if (!officialRoot || !isRuntimeDirectory(officialRoot, platform)) {
    return { available: false, updateAvailable: false, reason: "official-unavailable", source: null, managed: null };
  }
  const managed = inspectManagedRuntime(managedRoot, platform);
  const source = runtimeIdentity(officialRoot);
  if (!managed.installed) {
    return { available: true, updateAvailable: true, reason: "missing", source, managed: null };
  }
  const current = runtimeIdentity(managedRoot);
  let reason = "";
  if (source.buildId && current.buildId) {
    if (source.buildId !== current.buildId) reason = "build-id";
  } else if (source.fingerprint && current.fingerprint) {
    if (source.fingerprint !== current.fingerprint) reason = "fingerprint";
  } else if (source.openocdRevision && current.openocdRevision) {
    if (source.openocdRevision !== current.openocdRevision) reason = "openocd-revision";
  } else if (source.sourceKey !== current.sourceKey) {
    reason = "source-key";
  }
  return { available: true, updateAvailable: Boolean(reason), reason: reason || "current", source, managed: current };
}

function runtimeBusyError(error) {
  return Object.assign(
    new Error(
      "无法刷新 XR ProbeBridge 的 OpenOCD 副本：旧副本可能正在被 EmberProbe 的采样或调试使用。请先停止官方的采样/调试并重新加载窗口，然后再次执行“准备官方集成”。"
    ),
    { code: "XR_RUNTIME_IN_USE", cause: error }
  );
}

/**
 * Copy an official OpenOCD runtime into XR ProbeBridge's own storage. A first
 * install is copied to a temporary sibling before rename. With refresh:true an
 * existing managed copy is swapped behind a backup, so a failed copy or locked
 * executable never leaves a partial runtime in place. The source is read-only.
 */
async function installManagedRuntime(sourceRoot, managedRoot, { platform = process.platform, refresh = false } = {}) {
  if (!isRuntimeDirectory(sourceRoot, platform)) throw new Error("找不到可用的官方 EmberProbe OpenOCD 运行时。请先安装并激活官方 EmberProbe。");
  const destination = managedRoot;
  if (isRuntimeDirectory(destination, platform) && !refresh) return inspectManagedRuntime(destination, platform);
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const temporary = `${destination}.installing-${suffix}`;
  const backup = `${destination}.backup-${suffix}`;
  try {
    await fsp.cp(sourceRoot, temporary, { recursive: true, errorOnExist: false, force: false });
    if (!isRuntimeDirectory(temporary, platform)) throw new Error("复制后的 OpenOCD 运行时不完整");
    const sourceInfo = runtimeIdentity(sourceRoot);
    const origin = {
      schemaVersion: 1,
      sourceRootName: path.basename(sourceRoot),
      sourceBuildId: sourceInfo.buildId,
      sourceOpenocdRevision: sourceInfo.openocdRevision,
      installedAt: new Date().toISOString()
    };
    await fsp.writeFile(path.join(temporary, MANAGED_ORIGIN_NAME), `${JSON.stringify(origin, null, 2)}\n`, "utf8");
    let hadExisting = false;
    try {
      hadExisting = fs.existsSync(destination);
    } catch {
      hadExisting = false;
    }
    if (hadExisting) {
      try {
        await fsp.rename(destination, backup);
      } catch (error) {
        throw runtimeBusyError(error);
      }
      try {
        await fsp.rename(temporary, destination);
      } catch (error) {
        try {
          await fsp.rename(backup, destination);
        } catch {
          /* Keep the original error; the backup path remains recoverable. */
        }
        throw error;
      }
      // The new runtime is already live. A leftover backup is harmless and may
      // be cleaned by the next refresh if a scanner briefly holds a file.
      await fsp.rm(backup, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    } else {
      await fsp.rename(temporary, destination);
    }
  } catch (error) {
    await fsp.rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return inspectManagedRuntime(destination, platform);
}

function inspectManagedRuntime(managedRoot, platform = process.platform) {
  if (!isRuntimeDirectory(managedRoot, platform)) {
    return { installed: false, root: managedRoot, executable: "", scriptsRoot: "" };
  }
  const executable = executableForRuntime(managedRoot, platform);
  const scriptsRoot = scriptsRootForRuntime(managedRoot);
  const interfaceFile = path.join(scriptsRoot, "interface", INTERFACE_NAME);
  const g4File = path.join(scriptsRoot, "target", STM32G4_TARGET);
  let g4Patched = false;
  try {
    g4Patched = /^[ \t]*target create\b[^\r\n]*-ap-num[ \t]+0\b/m.test(fs.readFileSync(g4File, "utf8"));
  } catch {
    g4Patched = false;
  }
  const identity = runtimeIdentity(managedRoot);
  return {
    installed: true,
    root: managedRoot,
    executable,
    scriptsRoot,
    interfaceFile,
    g4Patched,
    buildId: identity.buildId,
    openocdRevision: identity.openocdRevision,
    identity
  };
}

function safeTargetFile(scriptsRoot, targetFile) {
  const normalized = String(targetFile || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!/\.cfg$/i.test(normalized) || normalized.split("/").some((part) => part === ".." || part === "" || part === ".")) {
    throw new Error("目标配置文件路径无效");
  }
  const root = path.resolve(scriptsRoot, "target");
  const file = path.resolve(root, ...normalized.split("/"));
  if (file !== root && !file.startsWith(root + path.sep)) throw new Error("目标配置文件超出 OpenOCD target 目录");
  return file;
}

/** Apply the known target correction to our own extracted runtime. */
async function prepareManagedTarget(runtime, { targetFile = STM32G4_TARGET, log = () => {} } = {}) {
  if (!runtime?.installed) throw new Error("XR ProbeBridge 的 OpenOCD 副本尚未安装");
  const targetPath = safeTargetFile(runtime.scriptsRoot, targetFile);
  if (!fs.existsSync(targetPath)) throw new Error(`找不到 OpenOCD 目标配置：${targetFile}`);
  let apPatch = { applied: false, supported: supportsKnownApPatch(targetFile), alreadyPresent: false };
  if (supportsKnownApPatch(targetFile)) {
    const original = await fsp.readFile(targetPath, "utf8");
    const patched = ensureApNumber(original, 0);
    if (!patched.found) throw new Error("无法在 stm32g4x.cfg 中找到 Cortex-M 目标创建语句，未写入 AP 修正");
    if (patched.changed) await fsp.writeFile(targetPath, patched.text, "utf8");
    apPatch = { applied: patched.changed, supported: true, alreadyPresent: patched.alreadyPresent };
    log(patched.alreadyPresent ? "STM32G4 目标已包含 -ap-num 0。" : "已为 STM32G4 目标补上 -ap-num 0。");
  } else {
    log(`目标 ${path.basename(targetFile)} 不在已验证的 AP 修正表中；XR-DAP 自动叠加可能需要另外补 AP 编号。`);
  }
  return { targetPath, apPatch };
}

/**
 * Generate helper-owned OpenOCD files for the given probe/target.
 * Does not edit official installed files or VS Code settings.
 */
async function prepareManagedFiles(runtime, { host, port, targetFile = STM32G4_TARGET, log = () => {} }) {
  if (!runtime?.installed) throw new Error("XR ProbeBridge 的 OpenOCD 副本尚未安装");
  const interfacePath = path.join(runtime.scriptsRoot, "interface", INTERFACE_NAME);
  await fsp.writeFile(interfacePath, renderXrInterface(host, port), "utf8");
  log(`已生成直连接口配置：${interfacePath}`);
  const { targetPath, apPatch } = await prepareManagedTarget(runtime, { targetFile, log });
  return { interfacePath, targetPath, apPatch };
}

function toOpenOcdPath(value) {
  return String(value).replace(/\\/g, "/");
}

function validateFirmwarePathForTcl(filePath) {
  if (/[{};\r\n]/.test(filePath)) throw new Error("固件路径包含 OpenOCD/Tcl 不支持的字符（花括号、分号或换行）");
}

/**
 * Build OpenOCD arguments for a one-shot program + verify + reset + exit.
 * @param {{scriptsRoot: string, interfaceFile: string, targetFile: string, firmware: string, serial?: string}} options
 */
function buildFlashArgs({ scriptsRoot, interfaceFile, targetFile, firmware, serial }) {
  if (!firmware || !path.isAbsolute(firmware)) throw new Error("固件必须使用绝对路径");
  validateFirmwarePathForTcl(firmware);
  const target = String(targetFile || "").replace(/\\/g, "/").replace(/^target\//i, "");
  const iface = String(interfaceFile || INTERFACE_NAME).replace(/\\/g, "/").replace(/^interface\//i, "");
  unsafeCheckCfgName(target, "目标配置");
  unsafeCheckCfgName(iface, "接口配置");
  const args = [
    "-s",
    scriptsRoot,
    "-f",
    `interface/${iface}`
  ];
  if (serial !== undefined && serial !== null && String(serial).trim()) {
    const usbSerial = String(serial).trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(usbSerial)) throw new Error("USB 探针序列号包含 OpenOCD/Tcl 不支持的字符");
    args.push("-c", `adapter serial ${usbSerial}`);
  }
  args.push(
    "-f",
    `target/${target}`,
    "-c",
    `program {${toOpenOcdPath(firmware)}} verify reset exit`
  );
  return args;
}

function unsafeCheckCfgName(value, label) {
  if (!/^[A-Za-z0-9_./-]+\.cfg$/i.test(value) || value.split("/").includes("..")) throw new Error(`${label}名称无效`);
}

module.exports = {
  INTERFACE_NAME,
  STM32G4_TARGET,
  buildFlashArgs,
  defaultUserDataRoot,
  ensureApNumber,
  executableForRuntime,
  findOfficialRuntime,
  inspectManagedRuntime,
  installManagedRuntime,
  isRuntimeDirectory,
  listTargetConfigs,
  managedRuntimeStatus,
  officialRuntimeCandidates,
  prepareManagedFiles,
  prepareManagedTarget,
  renderXrInterface,
  runtimeIdentity,
  safeTargetFile,
  scriptsRootForRuntime,
  supportsKnownApPatch,
  toOpenOcdPath,
  walkCfgFiles
};
