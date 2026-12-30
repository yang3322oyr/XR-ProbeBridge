# Changelog

## 0.5.0 — 2026-12-30

### Added

- Wi‑Fi status query, configuration and clearing for an online **USB**
  XR-DAP, using CMSIS-DAP vendor command `0x86` over native USB bulk pipes.
  The helper uses Windows WinUSB APIs directly and needs no COM port, serial
  driver, Node dependency, cloud service or file containing credentials.
- Target MCU flashing for an online USB probe with the managed OpenOCD:
  `interface/cmsis-dap.cfg`, `adapter serial <probe serial>`, the selected
  target config, and the existing guarded program/verify/reset flow.

### Changed

- Wi‑Fi query/configure/clear are enabled only when the selected confirmed
  probe is connected by USB. A Wi‑Fi/TCP selection keeps those three actions
  disabled; target flashing is enabled for either online transport.
- The maintenance card shows an explicit USB capability badge and per-action
  disabled reasons. A successful USB Wi‑Fi save/clear marks the restarting
  USB probe offline until the user scans again.
- Credential-safe USB vendor transfers share the existing protocol encoder/parser:
  no password is placed in process arguments, logs, error messages or disk,
  and disconnect status displays “-”/“未知” instead of zeroed IP/RSSI fields.

## 0.4.0 — 2026-12-27

### Added

- Detect stale managed OpenOCD copies using official `BUILD-INFO.json`:
  compare `buildId`/`openocdRevision` (then a content fingerprint and source
  directory marker for builds without an ID) instead of trusting file times.
  The integration card now warns when official EmberProbe ships a newer
  runtime than the managed copy.
- Refresh the managed runtime only through the explicit approved “准备官方
  EmberProbe 集成” flow. The official runtime is copied to a temporary
  sibling, the old managed copy is moved to a backup, and the new copy is
  swapped in atomically. The direct-TCP interface and STM32G4 `-ap-num 0`
  patch are then regenerated on the new runtime.

### Fixed

- Existing managed copies are no longer permanently pinned to the official
  runtime that happened to be present at first prepare. After upgrading
  EmberProbe, preparing the integration refreshes the managed copy from the
  old 0.9.6 build (`e5888bda…`) to the installed 0.9.8 build (`782e24ef5…`).
- A failed swap restores the previous runtime intact. If Windows reports the
  old copy is locked by an active official sampling/debug process, the update
  fails with a clear message and leaves the old copy untouched. Other
  commands reuse the existing copy and never refresh it silently.

## 0.3.0 — 2026-12-27

### Added

- Automatically try the most recently confirmed probe once when the window
  reloads: Wi‑Fi/TCP uses a read-only `DAP_Info` exchange and USB is matched
  against the current PnP inventory. With no stored probe, or when the quick
  attempt fails, the extension automatically runs a full mDNS + USB scan.
- Dynamic scan/connection status in the card sidebar: spinner, descriptive
  text, elapsed seconds, and a red Reset button. While active, existing cards
  and controls are dimmed and made inert so scan cannot be triggered twice.
  Reset invalidates the in-flight generation and ignores late results.

### Changed

- A successful connection or scan permanently removes all other historical
  records. Only the currently identified connection(s) are retained as the
  fast-reconnect target for the next reload.
- The webview receives only confirmed online probes. The whole historical
  address section is gone; offline state no longer displays old serials,
  endpoints or saved history.
- Official EmberProbe integration no longer asks for or depends on an MCU
  target. The official extension auto-detects it; XR ProbeBridge always
  prepares the verified STM32G4 AP correction in its managed copy.

### Removed

- Both refresh-only scan icons (native view-title action and webview header).
- The “MCU 目标” and “连接诊断” controls, the target-selection command, and
  the diagnostics command.

## 0.2.0 — 2026-12-27

### Changed

- Replace the plain native TreeView sidebar with a CSP-hardened WebviewView.
  The new card layout follows EmberProbe's visual language: rounded bordered
  panels, a coloured probe-status card, small metadata squares, full-width
  primary actions, two-column action tiles, a compact history foldout and
  status pills. It uses VS Code theme variables, with light-theme overrides.
- The card UI has a pure testable view model. Connectivity stays unambiguous:
  green only for a probe confirmed by the latest scan in this session, amber
  history with “不计为已连接”, disabled hardware actions while no online
  Wi‑Fi/TCP probe is available.
- When the remembered selection is offline but a scan finds exactly one live
  probe (for example the same hardware obtained a new IP), automatically make
  that verified probe current instead of keeping a stale selection.

## 0.1.1 — 2026-12-27

### Fixed

- Do not present historical probe addresses as connected probes. Only entries
  returned by mDNS/USB in the latest scan of the current session count as
  online; saved/manual/settings-derived endpoints move to a collapsed
  “历史/未验证地址（本次未发现）” group and cannot be selected or used for
  hardware commands while offline. Online state is session-only; `lastSeen`
  is informational. A scan with nothing connected now reports 0 online even
  if old addresses remain in history. Manual additions no longer auto-select
  an unverified endpoint; diagnostics prints online versus historical counts.

## 0.1.0 — 2026-12-27

First development preview. This is an initial, partly unpackaged foundation and
not a Marketplace release.

### Added

- Independent activity-bar view `XR ProbeBridge` and 12 registered commands.
- Repainted "twin-flow signal bridge" brand artwork: two circular probe pads
  linked by two interwoven, rounded cyan-to-green gradient flow lines on a
  slightly deeper navy `#101B36` background. Vector source in `media/icon.svg`,
  rendered PNG via `npm run icon`, and a matching monochrome activity-bar SVG.
- XR probe discovery: mDNS `_xrdap._tcp.local`, Windows USB CMSIS-DAP PnP
  inventory, endpoint parsing and manual address entry. Existing
  `emberprobe.xrdap.spec` / legacy `xrEndpoint` TCP settings seed the list.
- Managed OpenOCD installation copied from the user's extracted official
  EmberProbe runtime into XR ProbeBridge's own global storage.
- Generation of a direct-TCP `scripts/interface/xr-openocd.cfg` (no localhost
  3246 bridge) and STM32G4 AP correction (`-ap-num 0`).
- Public EmberProbe integration: writes `backend`, `openocdPath` and
  `xrdap.spec`; saves original workspace values; restores them on demand.
- XR Wi-Fi vendor commands over CMSIS-DAP TCP: query, save/reconnect and clear,
  using command `0x86`; passwords are not logged or persisted.
- Own XR target flash command (`program + verify + reset exit`) using the
  helper-managed OpenOCD and cancellation support.
- Optional ESP probe firmware flash flow via user-installed `python -m esptool`
  (experimental, not hardware-validated in this version).
- Diagnostics output and safe secret-free logging.
- Unit tests for protocol framing, Wi-Fi request/response, synthetic mDNS,
  target-config patching, managed runtime copying, esptool arguments, discovery
  merging and extension activation.

### Known limitations

- No standalone VS Code debug adapter yet (`XR 调试` still uses official
  EmberProbe's debugger in this preview).
- Automatic managed integration is implemented for Wi-Fi/TCP probes only. USB
  discovery is listed, but automatic USB integration and own USB flashing need
  hardware validation.
- Hardware validation status for this codebase is recorded in its project
  README; unit-test coverage is not a substitute for real-board acceptance.

### Fixed

- Release the command busy lock immediately after showing a non-modal
  notification. Previously the success notification after preparing the
  official integration was awaited, so later commands could be rejected with
  “正在执行上一项操作” until that notification was dismissed.
- The official-integration success notification now also offers
  “重新加载窗口”. Hardware validation showed that an already-open official
  EmberProbe sidebar may keep using its old OpenOCD until the window is
  reloaded; after reload the managed copy drove native XR-DAP sampling.
