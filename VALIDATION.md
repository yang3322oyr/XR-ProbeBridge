# XR ProbeBridge 0.1.x 实机验收记录

日期：2026-12-27（Asia/Shanghai）  
环境：Windows x64、VS Code 1.151.1、Keil_text profile、官方 EmberProbe 0.9.6、XR-DAP-S3（Wi‑Fi 10.241.194.52:3241 与 USB 同时连接）、STM32G4 目标。

初轮记录只使用安装到 Keil_text 的 `local-dev.xr-probe-bridge@0.1.0` 实际界面/状态；0.1.1 的离线显示修复复验见文末。不代替其它环境的验证。测试过程中未保存或打印 Wi‑Fi 密码；以下是脱敏摘要。

## 通过项

| 项目 | 结果 |
| --- | --- |
| 安装与激活 | VSIX 安装成功；活动栏出现 XR ProbeBridge；扩展宿主日志记录 `_doActivateExtension local-dev.xr-probe-bridge`，activationEvent 为 `onView:xrProbeBridge.main`。 |
| 侧栏渲染 | 当前探针、已知探针组、探针命令、官方集成组、Wi‑Fi 与维护组均正常显示。 |
| 实时发现 | 探针同时接 Wi‑Fi 和 USB 后点击“扫描 XR 探针”，通知显示“发现 2 个探针（Wi‑Fi 1，USB 1）”；列表显示序列号、`esp32s3`、固件 `0.7.0` 和两个端点。 |
| 探针选择 | 点击 USB 行后当前探针变为 `XROBOT-XRDAP-80456B56AE00 usb`；重新点击 Wi‑Fi 行后切回 `10.241.194.52:3241`。状态写入扩展自己的 `workspaceState`。 |
| Wi‑Fi 状态 | 选中 Wi‑Fi 探针后执行“查询探针 Wi‑Fi 状态”成功：`connected=true, started=true, rssi=-30dBm`；通知显示已连接、当前 IP 和 RSSI。 |
| Wi‑Fi 配置入口 | “配置探针 Wi‑Fi…”读取状态并打开标题为“配置探针 Wi‑Fi（1/2）”的遮罩输入流程，SSID 已正确预填；按 Esc 取消，没有向探针写配置。 |
| MCU 目标选择 | QuickPick 显示托管 OpenOCD 的 `target/*.cfg`；过滤并选择 `stm32g4x.cfg`，提示“已适配 STM32G4 AP 探测”，状态保存为目标。 |
| 准备官方集成 | 原生确认框列明探针、TCP 端点和目标；确认后写入 `emberprobe.backend=openocd`、`openocdPath=<助手 storage>/openocd/bin/openocd.exe`、`emberprobe.xrdap.spec=tcp:10.241.194.52:3241`，并保存原设置备份。 |
| 托管运行时文件 | 助手自己目录下的 `xr-openocd.cfg` 直连 10.241.194.52:3241，无 3246 代理；`stm32g4x.cfg` 的目标创建行包含 `-ap-num 0`。 |
| 托管 OpenOCD 硬件连接 | 直接运行助手副本 `openocd.exe -s ... -f interface/xr-openocd.cfg -f target/stm32g4x.cfg -c "init; targets; shutdown"` 成功；日志为 TCP backend、FW 2.0.0、序列号 XRobot-XRDAP-80456B56AE00、SWD DPIDR 0x2ba01477、Cortex‑M4 target detected。 |
| 官方原生采样 | 重新加载 Keil_text 窗口后，在官方侧栏点击“开始采样”；图表显示 `XR-DAP | 106.7kb/s | 5925.4Hz`（另一时刻 96.3kb/s、5347.2Hz），实时值正常变化，右侧状态“采样中”；随后点击“停止采样”，恢复已停止。 |
| 诊断 | “显示连接诊断”在 Output → XR ProbeBridge 写出完整报告，正确报告探针、目标、官方三项设置、助手副本、AP 修正、接口文件存在及官方集成状态。 |
| 撤销设置 | 确认“撤销官方集成设置”后，工作区设置恢复为准备前的三个原值（原文件没有 `backend`/`openocdPath`），状态中的备份清除，通知显示恢复成功；助手 OpenOCD 副本保留。 |
| 再次集成 | 撤销后再次执行“准备官方 EmberProbe 集成”成功并重新写入托管路径；最终保留在已准备状态。 |
| 目标烧录入口 | “XR 烧录目标固件…”能列出工作区 Debug 固件 `Kawashiro_Frame_G474.axf` 并提供浏览入口；在最终烧录确认前按 Esc 取消，未写 Flash。 |
| 探针固件入口 | “升级 XR 探针 ESP 固件…”能列出串口 COM3/COM4/COM24/COM25/COM35 与手动输入；在选择端口后立即取消，未进入下载模式、未写探针固件。 |

## 验收中发现并修复的问题

1. **非模态通知占住命令忙碌锁。** 首次准备官方集成成功后，通知仍留在右下角；随后运行诊断被拒绝并提示“XR ProbeBridge 正在执行上一项操作，请等待其完成。” 原因是在 `prepareOfficial()` 里 `await showInformationMessage(...)`，而 VS Code 的非模态通知只在点击按钮或关闭后才 resolve。  
   修复：通知改为非阻塞 `.then(...)`；另一处同类“尚无探针，先扫描吗？”也改为非阻塞。已添加回归测试约束，并重新打包、覆盖安装、重载。修复后在成功通知仍显示的情况下立即运行诊断成功。
2. **已打开的官方侧栏可能继续等旧 OpenOCD。** 本机官方侧栏先前已打开并配置过 `xr-openocd.cfg`。外部更新 `openocdPath` 后直接点官方“开始采样”，状态仍为已停止；重载窗口后同一操作成功并进入原生 XR-DAP。  
   修复：准备成功通知新增“重新加载窗口”按钮，中文 README 的步骤 7 明确建议重载一次；最终安装会包含该按钮。

## 尚未完成的验收

- 未实际提交 Wi‑Fi 保存（会改变探针网络并可能断开）与清除操作，也未输入任何真实 Wi‑Fi 密码。wire-level 编解码已有模拟服务器单测；查询和向导已实机验证。
- 未点击目标烧录的最终“烧录并校验”按钮，因此“通过 XR ProbeBridge 自己按钮完成一次真实 program/verify/reset”仍待用户同意后执行；托管 OpenOCD 的连通性已实机验证。
- 未实际烧录探针 ESP 固件（需要匹配的探针 `.bin` 镜像并承担升级失败风险）；只验证了串口选择入口。
- 独立调试适配器尚未实现；USB 自动集成/独立烧录仍是后续计划，当前 USB 只验证发现与选择。

## 0.1.1 离线显示修复复验（2026-12-27）

问题：0.1.0 在探针已断开后仍显示旧的“当前”探针，并且扫描结果把保存/设置中的地址重新算成“发现 1 个探针”。这会让历史记录看起来像在线连接。

修复后的实机复验（探针未连接；10.241.194.52:3241 TCP 连接超时，PnP 无 XR USB 设备）：

- 把 `local-dev.xr-probe-bridge@0.1.1` 安装到 Keil_text 并重载后，日志为“XR ProbeBridge v0.1.1 已激活”；界面显示“尚未确认探针在线 · 上次选择：usb”“在线 XR 探针 (0)”和折叠的“历史/未验证地址 (2) · 不计为已连接”。
- 在无探针状态下点击“扫描 XR 探针”，通知为“未发现在线 XR 探针。保留了 2 个历史/手动地址，它们不代表已连接；请检查供电、网络或 USB 后重新扫描。” 界面显示“未发现在线 XR 探针 · 上次选择：usb”，在线分组仍为 0。
- XR ProbeBridge 输出日志记录：`扫描完成：在线 Wi‑Fi/TCP 0 个，在线 USB 0 个；历史/未验证地址 2 个（不计为已连接）`；两个历史条目分别标为 `[本次未发现] wifi 10.241.194.52:3241 …` 与 `[本次未发现] usb usb …`。持久状态里的历史记录没有 `online` 标志，也没有被这次失败扫描刷新 `lastSeen`。
- 运行“显示连接诊断”：`当前选择: usb …（未验证/本次扫描未发现）`、`扫描状态: 最近一次扫描 …；在线 0 个`、`已保存/历史地址数: 2`、`官方集成状态: USB 历史条目：本次未发现在线`。
- 对历史地址执行“查询探针 Wi‑Fi 状态”被拦截，错误提示为“当前没有已确认在线的 XR 探针。请连接探针并点击「扫描 XR 探针」，然后选择在线列表中的探针。” 不会尝试连接旧地址或执行硬件操作。
- 单元测试增至 13 项：新增保存地址合并测试（无 live 结果不产生 online/lastSeen，被本次扫描命中才刷新）；扩展激活测试覆盖未扫描历史、扫描无结果、只有实际在线才可成为当前探针。`npm run check` 通过，VSIX 重新打包为 `xr-probe-bridge-0.1.1.vsix`。
