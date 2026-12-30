"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
function walk(dir, output = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(absolute, output);
    else output.push(absolute);
  }
  return output;
}

const jsFiles = [
  ...["src", "test", "scripts"].flatMap((dir) => walk(path.join(root, dir))).filter((file) => /\.(?:c?js)$/.test(file)),
  path.join(root, "media", "probeView.js")
];
for (const file of jsFiles) {
  const source = fs.readFileSync(file, "utf8");
  new vm.Script(source, { filename: path.relative(root, file) });
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
assert.equal(pkg.name, "xr-probe-bridge");
assert.equal(pkg.displayName, "XR ProbeBridge");
assert.ok(/^\d+\.\d+\.\d+$/.test(pkg.version), "version must be plain semver");
assert.ok(pkg.license === "MIT", "original project license must stay MIT");
assert.ok(fs.existsSync(path.join(root, "LICENSE")), "LICENSE is required");
assert.ok(fs.existsSync(path.join(root, "README.md")), "README is required");
assert.ok(fs.existsSync(path.join(root, pkg.main)), "main entry is missing");
assert.ok(fs.existsSync(path.join(root, pkg.icon)), "icon is missing");
const png = fs.readFileSync(path.join(root, pkg.icon));
assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "icon must be a PNG");
const width = png.readUInt32BE(16);
const height = png.readUInt32BE(20);
assert.ok(width >= 128 && height >= 128, "icon must be at least 128x128");
assert.equal(width, 834, "rendered icon width should match the vector canvas");
assert.equal(height, 834, "rendered icon height should match the vector canvas");
const vector = fs.readFileSync(path.join(root, "media", "icon.svg"), "utf8");
assert.ok(vector.includes('viewBox="0 0 834 834"'), "vector icon canvas is missing");
assert.ok(vector.includes('fill="#101B36"'), "vector icon must contain the approved navy background");
assert.ok(vector.includes("<linearGradient"), "vector icon gradient is missing");
assert.ok(fs.existsSync(path.join(root, "media", "activity.svg")), "activity bar icon is missing");
const mainView = pkg.contributes.views.xrProbeBridge.find((view) => view.id === "xrProbeBridge.main");
assert.equal(mainView.type, "webview", "the sidebar must use the card-style WebviewView");
assert.ok(fs.existsSync(path.join(root, "media", "probeView.css")), "webview stylesheet is missing");
assert.ok(fs.existsSync(path.join(root, "media", "probeView.js")), "webview renderer is missing");
assert.ok(fs.existsSync(path.join(root, "src", "core", "usbDap.ps1")), "USB DAP vendor-command helper is missing");

const commands = pkg.contributes.commands.map((command) => command.command);
assert.equal(new Set(commands).size, commands.length, "command ids must be unique");
assert.ok(!commands.includes("xrProbeBridge.showDiagnostics"), "connection diagnostics command must stay removed");
assert.ok(!commands.includes("xrProbeBridge.chooseTarget"), "target selection must not be a user-facing integration command");
assert.ok(!pkg.contributes.menus?.["view/title"], "the native view-title refresh action must stay removed");
const rendererSource = fs.readFileSync(path.join(root, "media", "probeView.js"), "utf8");
assert.ok(!rendererSource.includes("renderHistory") && !rendererSource.includes("历史/未验证地址"), "history records must not be rendered");
assert.ok(!rendererSource.includes("xrProbeBridge.showDiagnostics"), "diagnostics tile must stay removed");
assert.ok(!rendererSource.includes("xrProbeBridge.chooseTarget"), "official integration must not ask the user to select an MCU target");
assert.ok(rendererSource.includes("activity-elapsed") && rendererSource.includes("reset-activity"), "dynamic scan status and reset action are required");
const source = fs.readFileSync(path.join(root, "src", "extension.js"), "utf8");
for (const id of commands) assert.ok(source.includes(id), `registered command missing: ${id}`);
assert.ok(!/activationEvents[^]*?"\*"/.test(JSON.stringify(pkg)), "no '*' activation event");
assert.ok(pkg.capabilities?.untrustedWorkspaces?.supported === false, "untrusted workspaces must be disabled");

console.log(`check passed: ${jsFiles.length} JavaScript files, ${commands.length} commands, icon ${width}x${height}`);
