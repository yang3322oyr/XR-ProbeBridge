"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const { parseTcpEndpoint, toXrdapSpec, validateXrdapSpec } = require("../src/core/endpoint");
const {
  DapTcpFrameDecoder,
  XrProbeTcpClient,
  buildWifiClearRequest,
  buildWifiSaveRequest,
  encodeDapTcpFrame,
  parseWifiStatusResponse
} = require("../src/core/protocol");
const {
  buildPtrQuery,
  encodeDnsName,
  parseDnsMessage,
  recordsToProbes
} = require("../src/core/mdns");
const { dedupeProbes, mergeScanResults, sanitizeProbe, scanProbes } = require("../src/core/discovery");
const { buildViewModel } = require("../src/core/viewModel");
const {
  buildFlashArgs,
  ensureApNumber,
  findOfficialRuntime,
  installManagedRuntime,
  managedRuntimeStatus,
  prepareManagedFiles,
  prepareManagedTarget,
  renderXrInterface,
  runtimeIdentity,
  safeTargetFile,
  supportsKnownApPatch
} = require("../src/core/openocd");
const { buildEsptoolFlashArgs } = require("../src/core/esptool");
const { XrProbeUsbWifi, XrUsbWifiError, exchangeUsbVendor } = require("../src/core/usbWifi");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("endpoint: parse TCP formats and produce xrdap.spec", () => {
  assert.deepEqual(parseTcpEndpoint("10.241.194.52:3241"), {
    host: "10.241.194.52",
    port: 3241,
    endpoint: "10.241.194.52:3241",
    spec: "tcp:10.241.194.52:3241"
  });
  assert.equal(parseTcpEndpoint("tcp:127.0.0.1:3241").endpoint, "127.0.0.1:3241");
  assert.equal(parseTcpEndpoint("tcp://xrdap-56ae00.local").port, 3241);
  assert.equal(parseTcpEndpoint("[fe80::1]:3242").spec, "tcp:[fe80::1]:3242");
  assert.throws(() => parseTcpEndpoint("host:70000"), /端口/);
  assert.throws(() => parseTcpEndpoint("bad host:3241"), /无效/);
  assert.throws(() => parseTcpEndpoint("fe80::1"), /IPv6/);
  assert.equal(toXrdapSpec({ kind: "wifi", endpoint: "10.0.0.2:3241" }), "tcp:10.0.0.2:3241");
  assert.equal(toXrdapSpec({ kind: "usb", endpoint: "usb", serial: "XRobot-XRDAP-123" }), "usb:XRobot-XRDAP-123");
  assert.equal(toXrdapSpec({ kind: "wifi", endpoint: "usb" }), "usb");
  assert.equal(validateXrdapSpec("tcp:10.0.0.2:3241"), "tcp:10.0.0.2:3241");
  assert.throws(() => validateXrdapSpec("10.0.0.2:3241"), /tcp:/);
});

test("protocol: DAP TCP framing handles splits, multiple frames and leading noise", () => {
  const first = encodeDapTcpFrame(Buffer.from([0x86, 0]), 1);
  assert.equal(first.subarray(0, 4).toString("ascii"), "DAP\0");
  assert.equal(first.readUInt16LE(4), 2);
  assert.equal(first[6], 1);
  const second = encodeDapTcpFrame(Buffer.from([0x86, 0, 1, 2, 3]), 2);
  const decoder = new DapTcpFrameDecoder();
  assert.deepEqual(decoder.push(Buffer.concat([Buffer.from("noise"), first, second.subarray(0, 3)])), [
    { payload: Buffer.from([0x86, 0]), type: 1, flags: 0 }
  ]);
  assert.deepEqual(decoder.push(second.subarray(3)), [
    { payload: Buffer.from([0x86, 0, 1, 2, 3]), type: 2, flags: 0 }
  ]);
});

test("protocol: Wi-Fi vendor commands and status parsing", () => {
  const save = buildWifiSaveRequest("lab", "password");
  assert.deepEqual([...save.subarray(0, 6)], [0x86, 1, 3, 0x6c, 0x61, 0x62]);
  assert.equal(save[6], 8);
  assert.equal(save.subarray(7).toString(), "password");
  assert.throws(() => buildWifiSaveRequest("", "password"), /SSID/);
  assert.throws(() => buildWifiSaveRequest("x".repeat(33), ""), /SSID/);
  assert.throws(() => buildWifiSaveRequest("lab", "short"), /密码/);
  assert.deepEqual([...buildWifiClearRequest()], [0x86, 2, 0xa5]);
  const response = Buffer.concat([
    Buffer.from([0x86, 0, 3, 192, 168, 1, 20, 0xc4, 3]),
    Buffer.from("lab"),
    Buffer.from([0, 0])
  ]);
  const status = parseWifiStatusResponse(response);
  assert.deepEqual(status, {
    started: true,
    connected: true,
    nvsRepaired: false,
    ip: "192.168.1.20",
    rssi: -60,
    ssid: "lab",
    clearReason: 0,
    resetReason: 0
  });
  assert.throws(() => parseWifiStatusResponse(Buffer.from([0x86, 0])), /过短/);
  assert.throws(() => parseWifiStatusResponse(Buffer.from([0x86, 7])), /状态码/);
});

test("protocol: client against a fake XR TCP server, password never leaks in errors", async () => {
  const received = [];
  const server = net.createServer((socket) => {
    const decoder = new DapTcpFrameDecoder();
    socket.on("data", (chunk) => {
      for (const frame of decoder.push(chunk)) {
        received.push(frame.payload);
        if (frame.payload[0] === 0x86 && frame.payload[1] === 0) {
          const response = Buffer.concat([
            Buffer.from([0x86, 0, 3, 192, 168, 1, 20, 0xc4, 3]),
            Buffer.from("lab"),
            Buffer.from([0, 0])
          ]);
          // Deliberately split the response across two TCP writes.
          const framed = encodeDapTcpFrame(response, 2);
          socket.write(framed.subarray(0, 5));
          setTimeout(() => socket.write(framed.subarray(5)), 5);
        } else if (frame.payload[0] === 0x86) {
          socket.write(encodeDapTcpFrame(Buffer.from([0x86, 0]), 2));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const client = new XrProbeTcpClient({ host: "127.0.0.1", port, timeoutMs: 1500 });
    await client.connect();
    const status = await client.wifiQuery();
    assert.equal(status.ssid, "lab");
    assert.deepEqual(await client.wifiSave("lab", "password"), { ok: true });
    assert.deepEqual(await client.wifiClear(), { ok: true });
    assert.equal(received.length, 3);
    assert.equal(received[1].subarray(7).toString(), "password");
    assert.ok(!JSON.stringify(status).includes("password"));
    client.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("mDNS: parse a synthetic _xrdap._tcp.local answer", () => {
  const query = buildPtrQuery();
  assert.equal(query.subarray(0, 4).toString("hex"), "00000000");
  assert.equal(query.readUInt16BE(4), 1);
  assert.ok(query.toString("latin1").includes("_xrdap"));
  const rr = (name, type, data, ttl = 120) => {
    const head = Buffer.alloc(10);
    head.writeUInt16BE(type, 0);
    head.writeUInt16BE(1, 2);
    head.writeUInt32BE(ttl, 4);
    head.writeUInt16BE(data.length, 8);
    return Buffer.concat([encodeDnsName(name), head, data]);
  };
  const instance = "XR-DAP-56AE00._xrdap._tcp.local";
  const target = "xrdap-56ae00.local";
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(0, 0);
  srv.writeUInt16BE(0, 2);
  srv.writeUInt16BE(3241, 4);
  const txtParts = ["serial=XRobot-XRDAP-80456B56AE00", "chip=esp32s3", "fw=0.7.0"].map((s) => {
    const b = Buffer.from(s);
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  const header = Buffer.alloc(12);
  header.writeUInt16BE(4, 6);
  const packet = Buffer.concat([
    header,
    rr("_xrdap._tcp.local", 12, encodeDnsName(instance)),
    rr(instance, 33, Buffer.concat([srv, encodeDnsName(target)])),
    rr(instance, 16, Buffer.concat(txtParts)),
    rr(target, 1, Buffer.from([10, 241, 194, 52]))
  ]);
  const records = parseDnsMessage(packet);
  assert.equal(records.length, 4);
  const probes = recordsToProbes(records);
  assert.equal(probes.length, 1);
  assert.equal(probes[0].serial, "XRobot-XRDAP-80456B56AE00");
  assert.equal(probes[0].endpoint, "10.241.194.52:3241");
  assert.equal(probes[0].fw, "0.7.0");
});

test("USB Wi-Fi: native CMSIS-DAP vendor framing and secret-safe replies", async () => {
  // Actual bulk response from an XR-DAP-S3 connected via native USB WinUSB:
  // started, not connected, SSID WUST_HERO_HRJ, no saved erase/reset source 5.
  const actualReply = Buffer.from("86000100000000000D575553545F4845524F5F48524A0005", "hex");
  const sent = [];
  const client = new XrProbeUsbWifi({
    serial: "XROBOT-XRDAP-TEST",
    exchangeImpl: async (serial, payload) => {
      assert.equal(serial, "XROBOT-XRDAP-TEST");
      sent.push(Buffer.from(payload));
      if (payload.length === 2 && payload[0] === 0x86 && payload[1] === 0) return actualReply;
      if (payload[0] === 0x86 && (payload[1] === 1 || payload[1] === 2)) return Buffer.from([0x86, 0]);
      throw new Error("unexpected USB vendor command");
    }
  });
  const pending = await client.wifiQuery();
  assert.deepEqual(pending, {
    started: true,
    connected: false,
    nvsRepaired: false,
    ip: "",
    rssi: null,
    ssid: "WUST_HERO_HRJ",
    clearReason: 0,
    resetReason: 5
  });
  assert.deepEqual([...sent[0]], [0x86, 0]);
  await client.wifiSave("Lab WiFi", "supersecret");
  assert.deepEqual(sent[1], buildWifiSaveRequest("Lab WiFi", "supersecret"));
  await client.wifiClear();
  assert.deepEqual([...sent[2]], [0x86, 2, 0xa5]);
  assert.throws(() => buildWifiSaveRequest("Lab", "short"), /8–63 字节/);
  const failing = new XrProbeUsbWifi({ serial: "XROBOT-XRDAP-TEST", exchangeImpl: async () => Buffer.from([0x86, 1]) });
  await assert.rejects(
    () => failing.wifiSave("Lab", "supersecret"),
    (error) => error.code === "XR_WIFI_STATUS" && !error.message.includes("supersecret") && /状态码/.test(error.message)
  );
  const connected = Buffer.alloc(15);
  connected[0] = 0x86;
  connected[1] = 0;
  connected[2] = 3;
  connected.set([10, 1, 2, 3], 3);
  connected[7] = 214; // int8 -42 dBm
  connected[8] = 4;
  connected.write("XRD1", 9, "utf8");
  connected[13] = 1;
  connected[14] = 2;
  const online = await new XrProbeUsbWifi({ serial: "XROBOT-XRDAP-TEST", exchangeImpl: async () => connected }).wifiQuery();
  assert.equal(online.started, true);
  assert.equal(online.connected, true);
  assert.equal(online.ip, "10.1.2.3");
  assert.equal(online.rssi, -42);
  assert.equal(online.ssid, "XRD1");
  await assert.rejects(
    () => exchangeUsbVendor("bad serial; shutdown", Buffer.from([0x86, 0])),
    (error) => error instanceof XrUsbWifiError && error.code === "XR_USB_SERIAL_INVALID"
  );
});

test("OpenOCD: interface config is direct TCP and has no localhost bridge", () => {
  const text = renderXrInterface("10.241.194.52", 3241);
  assert.ok(text.includes("cmsis-dap tcp host 10.241.194.52"));
  assert.ok(text.includes("cmsis-dap tcp port 3241"));
  assert.ok(!text.includes("3246"));
  assert.ok(!text.includes("127.0.0.1"));
});

test("OpenOCD: STM32G4 AP patch is added exactly once", () => {
  const original = "target create $_TARGETNAME cortex_m -endian $_ENDIAN -dap $_CHIPNAME.dap\r\nflash bank x\r\n";
  const first = ensureApNumber(original, 0);
  assert.equal(first.changed, true);
  assert.equal(first.found, true);
  assert.ok(first.text.includes("target create $_TARGETNAME cortex_m -endian $_ENDIAN -dap $_CHIPNAME.dap -ap-num 0\r\n"));
  const second = ensureApNumber(first.text, 0);
  assert.equal(second.changed, false);
  assert.equal(second.alreadyPresent, true);
  assert.equal(second.text, first.text);
  assert.equal(ensureApNumber("# target create comment\n", 0).found, false);
  assert.equal(supportsKnownApPatch("stm32g4x.cfg"), true);
  assert.equal(supportsKnownApPatch("STM32G4X.CFG"), true);
  assert.equal(supportsKnownApPatch("stm32g0x.cfg"), false);
});

test("OpenOCD: one-shot flash args and path validation", () => {
  const firmware = path.resolve("/tmp/firmware.axf");
  const args = buildFlashArgs({ scriptsRoot: "C:/managed/openocd/scripts", interfaceFile: "xr-openocd.cfg", targetFile: "stm32g4x.cfg", firmware });
  assert.equal(args[args.indexOf("-c") + 1], `program {${firmware.replace(/\\/g, "/")}} verify reset exit`);
  assert.ok(args.includes("interface/xr-openocd.cfg"));
  assert.ok(args.includes("target/stm32g4x.cfg"));
  assert.ok(!args.includes("adapter serial") && !args.some((arg) => /^adapter serial /.test(arg)));
  const usbArgs = buildFlashArgs({
    scriptsRoot: "C:/managed/openocd/scripts",
    interfaceFile: "cmsis-dap.cfg",
    targetFile: "stm32g4x.cfg",
    firmware,
    serial: "XROBOT-XRDAP-1CDBD48329EC"
  });
  assert.ok(usbArgs.includes("interface/cmsis-dap.cfg"));
  assert.ok(!usbArgs.includes("interface/xr-openocd.cfg"));
  assert.equal(usbArgs[usbArgs.indexOf("-c") + 1], "adapter serial XROBOT-XRDAP-1CDBD48329EC");
  assert.ok(usbArgs.indexOf("interface/cmsis-dap.cfg") < usbArgs.indexOf("adapter serial XROBOT-XRDAP-1CDBD48329EC"));
  assert.ok(usbArgs.indexOf("adapter serial XROBOT-XRDAP-1CDBD48329EC") < usbArgs.indexOf("target/stm32g4x.cfg"));
  assert.equal(usbArgs[usbArgs.length - 1], `program {${firmware.replace(/\\/g, "/")}} verify reset exit`);
  assert.throws(() => buildFlashArgs({ scriptsRoot: "x", interfaceFile: "cmsis-dap.cfg", targetFile: "stm32g4x.cfg", firmware, serial: "bad; shutdown" }), /序列号/);
  assert.throws(() => buildFlashArgs({ scriptsRoot: "x", interfaceFile: "xr-openocd.cfg", targetFile: "stm32g4x.cfg", firmware: "relative.elf" }), /绝对路径/);
  assert.throws(() => buildFlashArgs({ scriptsRoot: "x", interfaceFile: "xr-openocd.cfg", targetFile: "../evil.cfg", firmware }), /目标配置/);
  assert.throws(() => buildFlashArgs({ scriptsRoot: "x", interfaceFile: "xr-openocd.cfg", targetFile: "stm32g4x.cfg", firmware: path.resolve("/tmp/x{y}.elf") }), /不支持的字符/);
  assert.throws(() => safeTargetFile("C:/x/target", "../evil.cfg"), /路径无效/);
});

test("OpenOCD: managed runtime copy is isolated and target gets AP number", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "xr-probe-bridge-test-"));
  try {
    const userData = path.join(tmp, "User");
    const runtimeName = "openocd-win32-x64-testhash";
    const source = path.join(userData, "globalStorage", "bakesheep.emberprobe", "emberprobe", runtimeName);
    const sourceScripts = path.join(source, "openocd", "scripts");
    await fsp.mkdir(path.join(source, "bin"), { recursive: true });
    await fsp.mkdir(path.join(sourceScripts, "interface"), { recursive: true });
    await fsp.mkdir(path.join(sourceScripts, "target"), { recursive: true });
    await fsp.writeFile(path.join(source, "bin", "openocd.exe"), "dummy exe");
    await fsp.writeFile(
      path.join(sourceScripts, "target", "stm32g4x.cfg"),
      "target create $_TARGETNAME cortex_m -endian $_ENDIAN -dap $_CHIPNAME.dap\nadapter speed 2000\n"
    );
    await fsp.writeFile(path.join(sourceScripts, "target", "stm32f4x.cfg"), "# fixture\n");
    await fsp.writeFile(path.join(sourceScripts, "interface", "cmsis-dap.cfg"), "# fixture\n");
    assert.equal(findOfficialRuntime({ platform: "win32", arch: "x64", userDataRoot: userData })?.root, source);
    const managedRoot = path.join(tmp, "extension-storage", "openocd");
    const installed = await installManagedRuntime(source, managedRoot, { platform: "win32" });
    assert.equal(installed.installed, true);
    assert.equal(installed.root, managedRoot);
    const assets = await prepareManagedFiles(installed, {
      host: "10.241.194.52",
      port: 3241,
      targetFile: "stm32g4x.cfg"
    });
    assert.equal(assets.apPatch.applied, true);
    const patched = await fsp.readFile(path.join(managedRoot, "openocd", "scripts", "target", "stm32g4x.cfg"), "utf8");
    assert.ok(patched.includes("-ap-num 0"));
    assert.equal(patched.match(/-ap-num 0/g).length, 1);
    const iface = await fsp.readFile(path.join(managedRoot, "openocd", "scripts", "interface", "xr-openocd.cfg"), "utf8");
    assert.ok(iface.includes("cmsis-dap tcp host 10.241.194.52"));
    const second = await installManagedRuntime(source, managedRoot, { platform: "win32" });
    assert.equal(second.installed, true);
    assert.equal((await fsp.readFile(path.join(managedRoot, "openocd", "scripts", "target", "stm32g4x.cfg"), "utf8")).match(/-ap-num 0/g).length, 1);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("OpenOCD: managed runtime refreshes when official BUILD-INFO changes and reapplies G4 patch", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "xr-probe-bridge-refresh-"));
  try {
    async function writeRuntime(root, { buildId, revision, marker }) {
      const scripts = path.join(root, "openocd", "scripts");
      await fsp.mkdir(path.join(root, "bin"), { recursive: true });
      await fsp.mkdir(path.join(scripts, "interface"), { recursive: true });
      await fsp.mkdir(path.join(scripts, "target"), { recursive: true });
      await fsp.writeFile(path.join(root, "bin", "openocd.exe"), `dummy exe ${marker}`);
      await fsp.writeFile(
        path.join(scripts, "target", "stm32g4x.cfg"),
        `# official build ${marker}\ntarget create $_TARGETNAME cortex_m -endian little -dap $_CHIPNAME.dap\n`
      );
      await fsp.writeFile(path.join(scripts, "target", "stm32f4x.cfg"), `# f4 ${marker}\n`);
      await fsp.writeFile(path.join(scripts, "interface", "cmsis-dap.cfg"), "# fixture\n");
      await fsp.writeFile(path.join(root, "BUILD-INFO.json"), JSON.stringify({ buildId, identity: { openocdRevision: revision } }, null, 2));
    }
    const sourceOld = path.join(tmp, "official-0.9.6", "openocd-win32-x64-oldhash");
    const sourceNew = path.join(tmp, "official-0.9.8", "openocd-win32-x64-newhash");
    const managed = path.join(tmp, "extension-storage", "openocd");
    await writeRuntime(sourceOld, { buildId: "build-old", revision: "rev-e5888", marker: "old" });
    await writeRuntime(sourceNew, { buildId: "build-new", revision: "rev-782e", marker: "new" });
    const first = await installManagedRuntime(sourceOld, managed, { platform: "win32" });
    assert.equal(first.buildId, "build-old");
    assert.equal(first.openocdRevision, "rev-e5888");
    assert.equal(runtimeIdentity(managed).buildId, "build-old");
    await prepareManagedFiles(first, { host: "10.0.0.50", port: 3241, targetFile: "stm32g4x.cfg" });
    const statusOld = managedRuntimeStatus(sourceOld, managed, { platform: "win32" });
    assert.equal(statusOld.available, true);
    assert.equal(statusOld.updateAvailable, false);
    assert.equal(statusOld.reason, "current");
    const statusNew = managedRuntimeStatus(sourceNew, managed, { platform: "win32" });
    assert.equal(statusNew.updateAvailable, true);
    assert.equal(statusNew.reason, "build-id");
    assert.equal(statusNew.source.buildId, "build-new");
    assert.equal(statusNew.managed.buildId, "build-old");
    // Existing callers keep the current copy unless an explicit refresh is requested.
    const passive = await installManagedRuntime(sourceNew, managed, { platform: "win32" });
    assert.equal(passive.buildId, "build-old");
    assert.match(await fsp.readFile(path.join(managed, "openocd", "scripts", "target", "stm32g4x.cfg"), "utf8"), /-ap-num 0/);
    // The official prepare path requests the swap, which brings in the new
    // runtime unchanged and removes the old interface/AP modifications.
    const refreshed = await installManagedRuntime(sourceNew, managed, { platform: "win32", refresh: true });
    assert.equal(refreshed.buildId, "build-new");
    assert.equal(refreshed.openocdRevision, "rev-782e");
    assert.equal(refreshed.g4Patched, false);
    const refreshedG4 = await fsp.readFile(path.join(managed, "openocd", "scripts", "target", "stm32g4x.cfg"), "utf8");
    assert.match(refreshedG4, /official build new/);
    assert.doesNotMatch(refreshedG4, /-ap-num/);
    await assert.rejects(fsp.access(path.join(managed, "openocd", "scripts", "interface", "xr-openocd.cfg")));
    const targetOnly = await prepareManagedTarget(refreshed, { targetFile: "stm32g4x.cfg" });
    assert.equal(targetOnly.apPatch.applied, true);
    assert.equal(targetOnly.apPatch.alreadyPresent, false);
    await assert.rejects(fsp.access(path.join(managed, "openocd", "scripts", "interface", "xr-openocd.cfg")), "USB target preparation must not create the TCP interface");
    const preparedAgain = await prepareManagedFiles(refreshed, { host: "10.0.0.51", port: 3241, targetFile: "stm32g4x.cfg" });
    assert.equal(preparedAgain.apPatch.alreadyPresent, true);
    assert.equal(preparedAgain.apPatch.applied, false);
    const patchedG4 = await fsp.readFile(path.join(managed, "openocd", "scripts", "target", "stm32g4x.cfg"), "utf8");
    assert.match(patchedG4, /official build new/);
    assert.equal(patchedG4.match(/-ap-num 0/g).length, 1);
    const interfaceAfter = await fsp.readFile(path.join(managed, "openocd", "scripts", "interface", "xr-openocd.cfg"), "utf8");
    assert.match(interfaceAfter, /cmsis-dap tcp host 10\.0\.0\.51/);
    assert.equal(managedRuntimeStatus(sourceNew, managed, { platform: "win32" }).updateAvailable, false);
    assert.equal(managedRuntimeStatus(sourceNew, managed, { platform: "win32" }).reason, "current");
    const siblings = await fsp.readdir(path.dirname(managed));
    assert.equal(siblings.filter((name) => /\.(backup|installing)-/.test(name)).length, 0, "successful refresh must remove temporary and backup copies");
    assert.equal(runtimeIdentity(sourceOld).buildId, "build-old", "official source must remain untouched");
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("OpenOCD: failed managed refresh restores the old runtime and locked copy reports a busy error", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "xr-probe-bridge-rollback-"));
  const originalRename = fsp.rename;
  try {
    async function writeRuntime(root, buildId, marker) {
      const scripts = path.join(root, "openocd", "scripts");
      await fsp.mkdir(path.join(root, "bin"), { recursive: true });
      await fsp.mkdir(path.join(scripts, "interface"), { recursive: true });
      await fsp.mkdir(path.join(scripts, "target"), { recursive: true });
      await fsp.writeFile(path.join(root, "bin", "openocd.exe"), `dummy ${marker}`);
      await fsp.writeFile(path.join(scripts, "target", "stm32g4x.cfg"), `# ${marker}\ntarget create $_TARGETNAME cortex_m -endian little -dap $_CHIPNAME.dap\n`);
      await fsp.writeFile(path.join(scripts, "interface", "cmsis-dap.cfg"), "# fixture\n");
      await fsp.writeFile(path.join(root, "BUILD-INFO.json"), JSON.stringify({ buildId, identity: { openocdRevision: marker } }));
    }
    const oldSource = path.join(tmp, "official", "openocd-win32-x64-old");
    const newSource = path.join(tmp, "official", "openocd-win32-x64-new");
    const managed = path.join(tmp, "storage", "openocd");
    await writeRuntime(oldSource, "old-build", "rev-old");
    await writeRuntime(newSource, "new-build", "rev-new");
    const installed = await installManagedRuntime(oldSource, managed, { platform: "win32" });
    await prepareManagedFiles(installed, { host: "10.0.0.52", port: 3241, targetFile: "stm32g4x.cfg" });
    // Simulate the new directory becoming unusable after the old copy was
    // moved aside. The old runtime must be restored intact.
    let renameCalls = 0;
    fsp.rename = async (...args) => {
      renameCalls += 1;
      if (renameCalls === 2) throw Object.assign(new Error("simulated rename failure"), { code: "EBUSY" });
      return originalRename(...args);
    };
    await assert.rejects(
      installManagedRuntime(newSource, managed, { platform: "win32", refresh: true }),
      /simulated rename failure/
    );
    fsp.rename = originalRename;
    assert.equal(renameCalls, 3, "old -> backup, failed temp -> destination, backup -> old");
    const restored = runtimeIdentity(managed);
    assert.equal(restored.buildId, "old-build");
    assert.equal(restored.openocdRevision, "rev-old");
    assert.match(await fsp.readFile(path.join(managed, "openocd", "scripts", "target", "stm32g4x.cfg"), "utf8"), /-ap-num 0/);
    assert.match(await fsp.readFile(path.join(managed, "openocd", "scripts", "interface", "xr-openocd.cfg"), "utf8"), /10\.0\.0\.52/);
    let siblings = await fsp.readdir(path.dirname(managed));
    assert.equal(siblings.filter((name) => /\.(backup|installing)-/.test(name)).length, 0);
    // If Windows refuses to move the old runtime because its executable is in
    // use, report a clear busy error and leave it untouched.
    fsp.rename = async () => {
      throw Object.assign(new Error("simulated sharing violation"), { code: "EPERM" });
    };
    await assert.rejects(
      installManagedRuntime(newSource, managed, { platform: "win32", refresh: true }),
      (error) => error.code === "XR_RUNTIME_IN_USE" && /正在被 EmberProbe 的采样或调试使用/.test(error.message)
    );
    fsp.rename = originalRename;
    assert.equal(runtimeIdentity(managed).buildId, "old-build");
    assert.match(await fsp.readFile(path.join(managed, "openocd", "scripts", "target", "stm32g4x.cfg"), "utf8"), /-ap-num 0/);
    siblings = await fsp.readdir(path.dirname(managed));
    assert.equal(siblings.filter((name) => /\.(backup|installing)-/.test(name)).length, 0);
  } finally {
    fsp.rename = originalRename;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("esptool: arguments are built without a shell and invalid inputs are rejected", () => {
  const firmware = path.resolve("/tmp/xrdap-esp32s3.bin");
  assert.deepEqual(
    buildEsptoolFlashArgs({ chip: "esp32s3", port: "COM5", firmware, baud: 921600 }),
    ["-m", "esptool", "--chip", "esp32s3", "--port", "COM5", "--baud", "921600", "write_flash", "0x0", firmware]
  );
  assert.throws(() => buildEsptoolFlashArgs({ chip: "stm32g4", port: "COM5", firmware }), /不支持的探针芯片/);
  assert.throws(() => buildEsptoolFlashArgs({ chip: "esp32s3", port: "COM5 & calc", firmware }), /串口名称无效/);
  assert.throws(() => buildEsptoolFlashArgs({ chip: "esp32s3", port: "COM5", firmware: "relative.bin" }), /绝对路径/);
  assert.throws(() => buildEsptoolFlashArgs({ chip: "esp32s3", port: "COM5", firmware, offset: "abc" }), /偏移/);
});

test("discovery: dedupe prefers rich mDNS entry over manual endpoint", async () => {
  const manual = { kind: "wifi", endpoint: "10.0.0.2:3241", host: "10.0.0.2", port: 3241, manual: true };
  const mdns = { kind: "wifi", endpoint: "10.0.0.2:3241", host: "10.0.0.2", port: 3241, serial: "XRobot-XRDAP-1", fw: "0.7.0" };
  const usb = { kind: "usb", endpoint: "usb", serial: "USB1" };
  const merged = dedupeProbes([manual, usb, mdns]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((p) => p.kind === "wifi").serial, "XRobot-XRDAP-1");
  assert.equal(sanitizeProbe({ endpoint: "x:1", kind: "wifi", host: "x", port: 1 }).endpoint, "x:1");
  const all = await scanProbes({
    timeoutMs: 1,
    manual: [manual],
    mdns: async () => [mdns],
    usb: async () => [usb]
  });
  assert.equal(all.length, 2);
  const fallback = await scanProbes({
    timeoutMs: 1,
    manual: [manual],
    mdns: async () => { throw new Error("mdns failed"); },
    usb: async () => []
  });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].endpoint, manual.endpoint);
});

test("discovery: remembered addresses stay offline until a live scan returns them", () => {
  const savedAt = "2026-12-27T05:00:00.000Z";
  const remembered = {
    kind: "wifi",
    endpoint: "10.0.0.9:3241",
    host: "10.0.0.9",
    port: 3241,
    manual: true,
    lastSeen: savedAt,
    detail: "来自 emberprobe.xrdap.spec"
  };
  const offline = mergeScanResults([remembered], [], "2026-12-27T07:10:00.000Z");
  assert.equal(offline.length, 1);
  assert.equal(offline[0].online, undefined, "a remembered address is not an online flag");
  assert.equal(offline[0].lastSeen, savedAt, "a failed scan must not refresh lastSeen");
  assert.equal(offline[0].manual, true);

  const liveMdns = {
    kind: "wifi",
    endpoint: "10.0.0.9:3241",
    host: "10.0.0.9",
    port: 3241,
    serial: "XRobot-XRDAP-TEST",
    chip: "esp32s3",
    fw: "0.7.0",
    detail: "mDNS"
  };
  const merged = mergeScanResults([remembered], [liveMdns], "2026-12-27T07:10:00.000Z");
  assert.equal(merged.length, 1);
  assert.equal(merged[0].lastSeen, "2026-12-27T07:10:00.000Z");
  assert.equal(merged[0].serial, "XRobot-XRDAP-TEST");
  assert.equal(merged[0].manual, true);
  assert.equal(sanitizeProbe(merged[0]).lastSeen, "2026-12-27T07:10:00.000Z");
});

test("view model: hides history and emits only confirmed online probes and activity", () => {
  const old = { kind: "wifi", endpoint: "10.0.0.8:3241", serial: "OLD", online: false };
  const live = { kind: "wifi", endpoint: "10.0.0.9:3241", serial: "NEW", chip: "esp32s3", fw: "0.7.0", online: true };
  const mixed = buildViewModel(
    { selected: old, probes: [old, live], hasScanned: true, integration: { level: "warning", summary: "未集成" } },
    "0.5.0"
  );
  assert.equal(mixed.status.heading, "检测到 1 个在线探针");
  assert.equal(mixed.counts.online, 1);
  assert.equal(mixed.historyProbes, undefined, "history records must not be sent to the webview");
  assert.ok(!JSON.stringify(mixed).includes("OLD"), "an offline address must not appear in the UI model");
  const noSelection = buildViewModel(
    { selected: null, probes: [live], hasScanned: true, integration: { level: "info", summary: "未准备" } },
    "0.5.0"
  );
  assert.equal(noSelection.status.heading, "检测到 1 个在线探针");
  assert.match(noSelection.status.primary, /从下方在线列表选择/);
  assert.equal(noSelection.canSelect, true);
  const offline = buildViewModel(
    { selected: old, probes: [old], hasScanned: true, integration: { level: "warning", summary: "未集成" } },
    "0.5.0"
  );
  assert.equal(offline.status.heading, "未发现在线 XR 探针");
  assert.ok(!JSON.stringify(offline).includes("OLD"), "offline status must not show the old serial");
  assert.ok(!JSON.stringify(offline).includes("10.0.0.8"), "offline status must not show the old endpoint");
  const active = buildViewModel(
    {
      selected: live,
      probes: [live],
      hasScanned: true,
      activity: { kind: "scanning", message: "正在扫描 USB 和局域网 XR 探针…", startedAt: 123456 },
      integration: { level: "ok", summary: "已准备" }
    },
    "0.5.0"
  );
  assert.equal(active.activity.kind, "scanning");
  assert.match(active.activity.message, /正在扫描/);
  assert.equal(active.activity.startedAt, 123456);
  assert.equal(active.canAccessWifi, false, "Wi-Fi setup is only available over USB");
  assert.equal(active.canFlashTarget, true, "Wi-Fi/TCP probes can still flash the target");
  assert.equal(active.canPrepareOfficial, true);
  const usb = { kind: "usb", endpoint: "usb", serial: "XROBOT-XRDAP-USB1", online: true };
  const fromUsb = buildViewModel(
    { selected: usb, probes: [usb, live], hasScanned: true, integration: { level: "info", summary: "USB：当前在线；自动准备待验证" } },
    "0.5.0"
  );
  assert.equal(fromUsb.status.tone, "online");
  assert.equal(fromUsb.canAccessWifi, true, "USB consoles must enable Wi-Fi query/configure/clear");
  assert.equal(fromUsb.canFlashTarget, true, "USB CMSIS-DAP must enable target flashing");
  assert.equal(fromUsb.canPrepareOfficial, false, "official integration remains Wi-Fi/TCP-only");
  assert.equal(fromUsb.counts.online, 2);
  assert.equal(offline.canFlashTarget, false);
  assert.equal(offline.canAccessWifi, false);
});

test("extension: activation registers commands and webview without touching any hardware", async () => {
  const Module = require("node:module");
  const originalLoad = Module._load;
  const commandIds = [];
  class FakeEventEmitter {
    constructor() {
      this.event = () => ({ dispose() {} });
    }
    fire() {}
    dispose() {}
  }
  class FakeTreeItem {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }
  class FakeThemeIcon {
    constructor(id) {
      this.id = id;
    }
  }
  class FakeUri {
    constructor(fsPath) {
      this.fsPath = fsPath;
      this.scheme = "file";
    }
    toString() {
      return this.fsPath;
    }
  }
  FakeUri.joinPath = (base, ...parts) => new FakeUri(path.join(base.fsPath, ...parts));
  const outputLines = [];
  const executedCommands = [];
  const registeredWebviewProviders = [];
  const fakeVscode = {
    EventEmitter: FakeEventEmitter,
    TreeItem: FakeTreeItem,
    ThemeIcon: FakeThemeIcon,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ProgressLocation: { Window: 10, Notification: 15 },
    ConfigurationTarget: { Workspace: 2 },
    MarkdownString: class {},
    Uri: FakeUri,
    version: "1.85.0",
    window: {
      createOutputChannel: () => ({ appendLine: (line) => outputLines.push(line), append() {}, show() {}, dispose() {} }),
      withProgress: async (_options, task) => task(),
      registerWebviewViewProvider: (id, provider) => {
        registeredWebviewProviders.push({ id, provider });
        return { dispose() {} };
      },
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showInformationMessage: async () => undefined
    },
    workspace: {
      isTrusted: true,
      onDidChangeConfiguration: () => ({ dispose() {} }),
      getConfiguration: () => ({ get: (_key, fallback) => fallback, inspect: () => undefined, update: async () => undefined })
    },
    commands: {
      registerCommand: (id) => {
        commandIds.push(id);
        return { dispose() {} };
      },
      executeCommand: async (...args) => {
        executedCommands.push(args);
        return undefined;
      }
    },
    extensions: { getExtension: () => undefined }
  };
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "vscode") return fakeVscode;
    return originalLoad.call(this, request, parent, isMain);
  };
  const extensionPath = require.resolve("../src/extension");
  delete require.cache[extensionPath];
  try {
    const extension = require("../src/extension");
    const backing = new Map();
    const context = {
      subscriptions: [],
      extension: { packageJSON: { version: "0.5.0" } },
      extensionUri: new FakeUri(path.join(__dirname, "..")),
      globalStorageUri: { fsPath: path.join(os.tmpdir(), "xr-probe-bridge-unused-storage") },
      workspaceState: {
        get: (key, fallback) => (backing.has(key) ? backing.get(key) : fallback),
        update: async (key, value) => backing.set(key, value)
      }
    };
    const bridge = extension.activate(context, { autoConnect: false });
    assert.equal(commandIds.length, 10);
    assert.ok(commandIds.includes("xrProbeBridge.prepareOfficial"));
    assert.ok(!commandIds.includes("xrProbeBridge.showDiagnostics"), "connection diagnostics command must be removed");
    assert.ok(!commandIds.includes("xrProbeBridge.chooseTarget"), "target selection command must be removed from the official integration UI");
    assert.deepEqual(registeredWebviewProviders.map((entry) => entry.id), ["xrProbeBridge.main"]);
    assert.equal(registeredWebviewProviders[0].provider, bridge.provider);
    assert.equal(bridge.uiState().selected, null);
    assert.equal(bridge.uiState().probes.length, 0);
    assert.ok(outputLines.some((line) => line.includes("已激活")));
    assert.equal(bridge.uiState().activity, null);
    let viewModel = buildViewModel(bridge.uiState(), "0.5.0");
    assert.equal(viewModel.status.tone, "idle");
    assert.equal(viewModel.status.heading, "尚未确认探针在线");
    assert.equal(viewModel.counts.online, 0);
    assert.equal(viewModel.canPrepareOfficial, false);
    // Saved selection/addresses from an earlier session are history, not proof
    // that a probe is connected after activation or after a failed scan.
    const stale = {
      kind: "wifi",
      name: "10.0.0.9",
      host: "10.0.0.9",
      port: 3241,
      serial: "XRobot-XRDAP-OLD",
      endpoint: "10.0.0.9:3241",
      lastSeen: "2026-12-27T05:00:00.000Z"
    };
    backing.set("xrProbeBridge.knownProbes", [stale]);
    backing.set("xrProbeBridge.selectedProbe", stale);
    let ui = bridge.uiState();
    assert.equal(ui.hasScanned, false);
    assert.equal(ui.selected.online, false);
    assert.equal(ui.probes[0].online, false);
    viewModel = buildViewModel(ui, "0.5.0");
    assert.equal(viewModel.status.tone, "history");
    assert.equal(viewModel.status.heading, "尚未确认探针在线");
    assert.ok(!JSON.stringify(viewModel).includes("OLD"), "offline history must not be displayed");
    assert.equal(viewModel.counts.online, 0);
    assert.equal(viewModel.historyProbes, undefined);
    assert.equal(viewModel.canAccessWifi, false);
    assert.equal(viewModel.canPrepareOfficial, false);
    assert.throws(() => bridge._requireSelection(), /确认在线/);
    bridge._lastScanAt = "2026-12-27T07:10:00.000Z";
    viewModel = buildViewModel(bridge.uiState(), "0.5.0");
    assert.equal(viewModel.status.heading, "未发现在线 XR 探针");
    assert.equal(viewModel.counts.online, 0);
    // Only a successful scan in this session may mark an endpoint online.
    bridge._liveProbeKeys = new Set(["10.0.0.9:3241"]);
    ui = bridge.uiState();
    assert.equal(ui.selected.online, true);
    assert.equal(ui.probes[0].online, true);
    viewModel = buildViewModel(ui, "0.5.0");
    assert.equal(viewModel.status.tone, "online");
    assert.equal(viewModel.status.heading, "当前在线探针");
    assert.equal(viewModel.counts.online, 1);
    assert.equal(viewModel.onlineProbes[0].selected, true);
    assert.equal(viewModel.canAccessWifi, false, "a Wi-Fi/TCP selection cannot open the USB-only Wi-Fi console");
    assert.equal(viewModel.canFlashTarget, true);
    assert.equal(viewModel.canPrepareOfficial, true);
    assert.equal(bridge._requireSelection().endpoint, "10.0.0.9:3241");
    assert.throws(() => bridge._requireUsbProbe(), /仅支持通过 USB 连接/);
    const usbProbe = {
      kind: "usb",
      name: "XR-DAP-S3 CMSIS-DAP",
      serial: "XROBOT-XRDAP-USB1",
      endpoint: "usb",
      lastSeen: "2026-12-27T08:00:00.000Z"
    };
    backing.set("xrProbeBridge.knownProbes", [stale, usbProbe]);
    backing.set("xrProbeBridge.selectedProbe", usbProbe);
    bridge._liveProbeKeys = new Set(["usb"]);
    ui = bridge.uiState();
    viewModel = buildViewModel(ui, "0.5.0");
    assert.equal(viewModel.status.tone, "online");
    assert.equal(viewModel.canAccessWifi, true);
    assert.equal(viewModel.canFlashTarget, true);
    assert.equal(viewModel.canPrepareOfficial, false);
    assert.equal(bridge._requireUsbProbe().serial, "XROBOT-XRDAP-USB1");
    backing.set("xrProbeBridge.knownProbes", [stale]);
    backing.set("xrProbeBridge.selectedProbe", stale);
    bridge._liveProbeKeys = new Set();
    // VS Code keeps non-modal notifications pending until the user acts on or
    // dismisses them. A command must release its busy lock without waiting.
    fakeVscode.window.showWarningMessage = () => new Promise(() => {});
    const probeSelectionReturned = await Promise.race([
      bridge.selectProbe().then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 200))
    ]);
    assert.equal(probeSelectionReturned, true, "selectProbe must not await a non-modal notification");
    const extensionSource = fs.readFileSync(path.join(__dirname, "..", "src", "extension.js"), "utf8");
    assert.ok(!/await\s+vscode\.window\.showInformationMessage/.test(extensionSource), "non-modal info notifications must not block the command busy lock");
    // WebviewView smoke: strict CSP, state pushes and a whitelist-only command bridge.
    let onWebviewMessage = null;
    const postedMessages = [];
    const webviewMock = {
      options: {},
      html: "",
      cspSource: "vscode-webview://smoke",
      asWebviewUri: (uri) => "https://resource.invalid/" + path.basename(uri.fsPath),
      onDidReceiveMessage: (callback) => {
        onWebviewMessage = callback;
        return { dispose() {} };
      },
      postMessage: async (message) => {
        postedMessages.push(message);
        return true;
      }
    };
    const viewMock = {
      webview: webviewMock,
      visible: true,
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} })
    };
    bridge.provider.resolveWebviewView(viewMock);
    assert.equal(webviewMock.options.enableScripts, true);
    assert.match(webviewMock.html, /Content-Security-Policy/);
    assert.ok(webviewMock.html.includes("probeView.js") && webviewMock.html.includes("probeView.css"));
    assert.ok(!webviewMock.html.includes("unsafe-inline"), "webview must not allow unsafe-inline script");
    await new Promise((resolve) => setImmediate(resolve));
    let latestState = postedMessages.filter((message) => message.type === "state").pop();
    assert.equal(latestState.viewModel.counts.online, 0);
    assert.equal(latestState.viewModel.historyProbes, undefined);
    onWebviewMessage({ type: "ready" });
    onWebviewMessage({ type: "command", command: "evil.command" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(executedCommands.length, 0, "unrecognized webview commands must be ignored");
    onWebviewMessage({ type: "command", command: "xrProbeBridge.showDiagnostics" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(executedCommands.length, 0, "removed diagnostics command must not be callable from the webview");
    onWebviewMessage({ type: "command", command: "xrProbeBridge.selectProbe", endpoint: "10.0.0.9:3241" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(executedCommands.length, 0, "stale history endpoint must not reach selectProbe");
    bridge._liveProbeKeys = new Set(["10.0.0.9:3241"]);
    onWebviewMessage({ type: "command", command: "xrProbeBridge.selectProbe", endpoint: "10.0.0.9:3241" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(executedCommands.length, 1);
    assert.equal(executedCommands[0][0], "xrProbeBridge.selectProbe");
    assert.equal(executedCommands[0][1].endpoint, "10.0.0.9:3241");
    // The red reset button invalidates the in-flight scan generation and makes
    // controls usable again; late scan results from the old generation are ignored.
    bridge._activity = { kind: "scanning", message: "正在扫描…", startedAt: Date.now() };
    bridge.busy = true;
    const tokenBeforeReset = bridge._operationToken;
    const epochBeforeReset = bridge._scanEpoch;
    onWebviewMessage({ type: "reset-activity" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bridge._activity, null);
    assert.equal(bridge.busy, false);
    assert.equal(bridge._operationToken, tokenBeforeReset + 1);
    assert.equal(bridge._scanEpoch, epochBeforeReset + 1);
    assert.ok(outputLines.some((line) => line.includes("旧扫描结果将被忽略")));
    // Reload fast path: verify the last probe once, keep only that verified
    // connection, and delete all older records.
    const older = { kind: "wifi", endpoint: "10.0.0.3:3241", serial: "OLDER", lastSeen: "2026-12-27T05:00:00.000Z" };
    const recent = { kind: "wifi", endpoint: "10.0.0.5:3241", serial: "RECENT", host: "10.0.0.5", port: 3241, lastSeen: "2026-12-27T06:00:00.000Z" };
    backing.set("xrProbeBridge.knownProbes", [older, recent]);
    backing.set("xrProbeBridge.selectedProbe", recent);
    bridge._liveProbeKeys = new Set();
    bridge._lastScanAt = null;
    bridge._activity = null;
    bridge.busy = false;
    bridge._autoConnect = true;
    let verifyCalls = 0;
    bridge._verifyLastProbe = async (probe) => {
      verifyCalls += 1;
      assert.equal(probe.endpoint, recent.endpoint);
      return sanitizeProbe({ ...probe, lastSeen: "2026-12-27T08:00:00.000Z" });
    };
    await bridge._autoConnectOnActivation();
    assert.equal(verifyCalls, 1, "reload must try the most recent probe exactly once");
    assert.equal(backing.get("xrProbeBridge.knownProbes").length, 1);
    assert.equal(backing.get("xrProbeBridge.knownProbes")[0].endpoint, recent.endpoint);
    assert.equal(backing.get("xrProbeBridge.selectedProbe").endpoint, recent.endpoint);
    assert.equal(bridge.uiState().selected.online, true);
    assert.equal(bridge.uiState().activity, null);
    assert.equal(bridge.busy, false);
    assert.ok(outputLines.some((line) => line.includes("自动连接成功") && line.includes("已清理其它历史记录")));
    // Successful full scan with a live result replaces the stored history with
    // only the currently identified connection(s).
    const fresh = {
      kind: "wifi",
      name: "10.0.0.6",
      host: "10.0.0.6",
      port: 3241,
      endpoint: "10.0.0.6:3241",
      serial: "FRESH",
      chip: "esp32s3",
      fw: "0.7.0"
    };
    backing.set("xrProbeBridge.knownProbes", [older, recent]);
    backing.set("xrProbeBridge.selectedProbe", older);
    bridge._liveProbeKeys = new Set();
    bridge._lastScanAt = null;
    bridge._activity = null;
    bridge.busy = false;
    bridge._discover = async () => [{ ...fresh }];
    assert.equal(await bridge.scanProbes(), true);
    assert.equal(backing.get("xrProbeBridge.knownProbes").length, 1);
    assert.equal(backing.get("xrProbeBridge.knownProbes")[0].endpoint, fresh.endpoint);
    assert.ok(backing.get("xrProbeBridge.knownProbes")[0].lastSeen);
    assert.equal(backing.get("xrProbeBridge.selectedProbe").endpoint, fresh.endpoint);
    assert.equal(bridge.uiState().probes.length, 1);
    assert.equal(bridge.uiState().selected.online, true);
    assert.equal(bridge.uiState().activity, null);
    assert.ok(outputLines.some((line) => line.includes("扫描成功") && line.includes("仅保留当前识别的 1 个连接")));
    // With no stored history, activation skips the fast path and goes straight
    // to the full discovery scan.
    backing.set("xrProbeBridge.knownProbes", []);
    backing.set("xrProbeBridge.selectedProbe", undefined);
    bridge._liveProbeKeys = new Set();
    bridge._lastScanAt = null;
    bridge._activity = null;
    bridge.busy = false;
    let fallbackOptions = null;
    const realScan = bridge.scanProbes;
    bridge.scanProbes = async (options) => {
      fallbackOptions = options;
      return false;
    };
    bridge._verifyLastProbe = async () => {
      throw new Error("must not try a historical probe when none exists");
    };
    await bridge._autoConnectOnActivation();
    assert.equal(fallbackOptions.automatic, true);
    assert.equal(typeof fallbackOptions.epoch, "number");
    assert.ok(outputLines.some((line) => line.includes("没有上次探针记录，开始自动扫描")));
    bridge.scanProbes = realScan;
    for (const disposable of context.subscriptions) disposable?.dispose?.();
  } finally {
    Module._load = originalLoad;
    delete require.cache[extensionPath];
  }
});

(async () => {
  let failed = 0;
  for (const item of tests) {
    try {
      await item.fn();
      console.log(`PASS ${item.name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${item.name}`);
      console.error(error && error.stack ? error.stack : error);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();
