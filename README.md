# XR ProbeBridge

**连接探针 · 配置网络 · 调试目标**

一个独立的 XR-DAP 探针 VS Code 辅助插件，提供设备发现、重载自动重连、Wi‑Fi 配置、固件维护和 OpenOCD 集成。

<p align="center"><img src="media/icon.png" width="220" alt="XR ProbeBridge 图标"></p>

> **开发预览版 0.4.0。** 本项目是独立的第三方项目，不是 EmberProbe 或 XRDAP-ESP 的官方发布。XR ProbeBridge 不修改已安装的官方 EmberProbe 文件，也不复用它的扩展 ID。自动 Wi‑Fi/TCP 集成链路已有实测依据，但打包后的扩展仍需完成文末列出的验收检查。

[GitHub 仓库](https://github.com/yang3322oyr/XR-ProbeBridge) · [问题反馈](https://github.com/yang3322oyr/XR-ProbeBridge/issues)

## 获取与安装

本仓库提供源代码和原创矢量资源，当前版本尚未发布到 VS Code Marketplace；VSIX 安装包是本地构建产物，不提交到仓库。

```powershell
git clone https://github.com/yang3322oyr/XR-ProbeBridge.git
cd XR-ProbeBridge
npm install
```

打开目录后按 F5 可在扩展开发主机中运行。需要本地 VSIX 时：

```powershell
npx @vscode/vsce package --no-dependencies --out xr-probe-bridge-0.4.0.vsix
code --install-extension .\xr-probe-bridge-0.4.0.vsix
```

正式发布前，请把 `package.json` 中的占位发布者 `local-dev` 替换成你自己的 Marketplace 发布者 ID。

## 解决什么问题

官方 EmberProbe 扩展可以照常更新。XR ProbeBridge 作为独立扩展与它并存，只负责 XR 特有的部分：

- 发现 XR-DAP 探针：mDNS、USB PnP 设备清单、手动填写 `host:port`，或使用工作区 EmberProbe 设置中已有的端点；
- 为官方 OpenOCD 生成直连的 CMSIS-DAP TCP 接口文件 `xr-openocd.cfg`，不再需要旧版 `127.0.0.1:3246` 转发桥；
- 准备一份由 XR ProbeBridge 自己管理的 OpenOCD 副本，并为 STM32G4 补上 `-ap-num 0`，让官方原生 XR-DAP 采样能够接管；
- 写入公开的工作区设置 `emberprobe.backend`、`emberprobe.openocdPath` 和 `emberprobe.xrdap.spec`，并支持备份和恢复；
- 通过厂商命令 `0x86` 查询、保存和清除探针的 Wi‑Fi 配置；
- 使用 XR ProbeBridge 自己的 OpenOCD 命令烧录目标 MCU 的 ELF/AXF；
- 可选地通过用户自己安装的 `python -m esptool` 烧录探针本体的 ESP 固件；
- 在输出面板记录发现、连接与集成日志，帮助区分 `Backend: OpenOCD` 回退和真正的 `Backend: XR-DAP` 采样。

更完整的需求文档和官方扩展问题记录保存在本地工作区的上一级 `XR_` 目录中，不包含在本 GitHub 仓库内。

## 环境要求

- Windows x64 上的 VS Code 1.85 或更高版本（其它平台尚未验证）。
- 已安装官方 **EmberProbe**（`bakesheep.emberprobe`）。官方扩展至少要运行过一次，并已将其内置 OpenOCD 运行时解压到 EmberProbe 的 `globalStorage`。XR ProbeBridge 会把该运行时复制到自己的存储目录，绝不写入 EmberProbe 的安装目录或运行时目录。官方更新后，助手会通过 `BUILD-INFO.json` 检测托管副本是否过旧，并在重新准备集成时安全刷新。
- 使用 Wi‑Fi 功能时：XR-DAP 探针与电脑在同一局域网，且 TCP 3241 端口可达。
- 烧录目标时：已准备对应目标芯片的 Debug `.elf` 或 `.axf` 固件。
- 可选的探针固件升级流程：Python 环境中有 `esptool` 并位于 `PATH` 中，或设置 `xrProbeBridge.pythonPath`。

## 使用方法

1. 打开要使用的 MCU 工程工作区，并先停止正在运行的 EmberProbe 采样或调试会话。
2. 点击活动栏中的 **XR ProbeBridge** 图标。
3. 重载窗口后不需要先点按钮：插件会用最近一次成功连接的探针自动尝试连接一次。连接成功就直接恢复绿色在线卡；没有最近记录或这次连接失败，则自动扫描 USB 和局域网探针。也可以随时点击 **扫描 XR 探针** 手动重试；探针正忙、无法响应 mDNS 时仍可用 **添加地址** 输入 `host:port`。
4. 在“在线 XR 探针”卡片中点击要使用的探针，将其设为当前探针。
5. 点击 **准备官方 EmberProbe 集成**，它会：
- 把官方 OpenOCD 运行时复制到 XR ProbeBridge 自己的 `globalStorage`；如果托管副本来自较旧的官方构建，先安全替换旧副本并恢复其只读来源（官方文件本身不改）；
   - 写入 `scripts/interface/xr-openocd.cfg`，直接连接所选探针端点；
   - 在托管副本的 `scripts/target/stm32g4x.cfg` 中补上 `-ap-num 0`；
   - 保存 `backend`、`openocdPath`、`xrdap.spec` 原来在工作区中的值，然后写入新的公开设置。
6. **在官方 EmberProbe 侧栏中需要手动操作一次：** 选择硬件后端 OpenOCD 和调试器 **`xr-openocd.cfg`**。**MCU 目标完全交给官方 EmberProbe 自动检测，不需要也不要在 XR ProbeBridge 中选择。** VS Code 不向其它扩展开放官方扩展的私有 `workspaceState`，因此 XR ProbeBridge 不会假装能替你操作官方下拉框。“已连接调试器”保持为空，或显示“接口脚本自行选择设备，不能在此选择”，对于 TCP 探针来说都是正常的。**如果官方侧栏此前已经打开，或点“开始采样”后仍没有启动，请点通知中的“重新加载窗口”后再试。** 实测中，已打开的官方窗口需要重载才能稳定读取新的 `openocdPath`。
7. 之后照常用官方 EmberProbe 的 **下载程序 / 烧录** 或 **复位调试**。要查看实时变量时开始采样，然后看 **波形窗口左上角**：必须显示 `XR-DAP | …Hz`。如果显示 `OpenOCD | …Hz`，请检查侧栏官方集成警告、官方侧栏及输出面板的 XR ProbeBridge 日志，再对照下面的排障清单。
8. 如果只想撤销写入 EmberProbe 的设置，运行 **撤销官方集成设置**。助手自己的 OpenOCD 副本会保留。

### 使用 XR ProbeBridge 自己的按钮

- **XR 烧录目标固件…** 在用户明确确认后，运行本扩展托管的命令：

  ```text
  openocd.exe -s <scripts> -f interface/xr-openocd.cfg -f target/<target> -c "program {<firmware>} verify reset exit"
  ```

  扩展不会经过 shell 执行，取消操作时只结束它自己启动的子进程。
- 完全独立的 **XR 调试适配器** 计划在后续版本实现。当前 0.3.x 中请继续使用官方 EmberProbe 的调试器；上面配置好的官方按钮和直连 OpenOCD 接口就是当前受支持的使用路径。只有运行此独立烧录按钮且从未保存过目标时，才会按需询问 OpenOCD 目标；官方集成流程绝不询问 MCU 目标。

### Wi‑Fi 与探针固件维护

- **查询 XR 探针 Wi‑Fi 状态**：显示是否启动/已连接、SSID、IP 和 RSSI。
- **配置 XR 探针 Wi‑Fi…**：通过密码遮罩输入框询问 SSID 和密码，密码不会写入日志或设置；然后发送厂商命令 `0x86`。
- **清除 XR 探针已保存的 Wi‑Fi**：清除探针保存的热点参数。
- **升级 XR 探针 ESP 固件…**：烧录的是 **探针自身的 ESP 芯片**，不是目标 MCU。它调用用户 Python 环境中的 `python -m esptool --chip … --port … --baud … write_flash 0x0 <probe-firmware.bin>`。该流程在完成真实硬件验证前保持“实验性”标记。

所有访问探针的命令都要求探针空闲。请先停止采样、调试、Keil/CLion/Ozone 或其它窗口的占用。XR 探针同一时间只接受一个客户端。

### 卡片式侧栏、自动重连与动态扫描

从 **0.2.0** 起，侧栏改为类似 EmberProbe 的卡片式布局；**0.3.0** 进一步精简：探针状态卡用绿色表示“当前在线探针”、用琥珀色表示“未发现在线”；端点、类型、芯片和固件放在小方格中；主操作使用整行蓝色按钮，添加地址、选择探针、Wi‑Fi 与维护等操作使用双列方格按钮。界面使用 VS Code 主题变量并适配浅色主题。顶部重复的刷新图标已移除，只保留主卡片里的“扫描 XR 探针”按钮。

**重载窗口后的自动连接：**

1. 插件读取上次成功确认的最近探针，先只尝试连接它一次。Wi‑Fi/TCP 用只读 `DAP_Info` 验证，USB 用当前 PnP 清单核对序列号。
2. 验证成功就把该探针恢复为绿色在线状态；若它未在线或没有记录，则自动进入完整扫描（mDNS + USB）。
3. 一旦连接或扫描成功，会永久删除其它历史地址，只保留本次实际识别到的连接（可能是一条，也可能是同时发现的多条在线连接），并把当前探针保存为下次重载的优先重连目标。
4. 扫描全部失败时不刷新旧记录，侧栏只显示“未发现在线 XR 探针”，不再展示历史连接卡片或旧地址列表。任何离线旧记录都不会计为在线，也不能用于硬件操作。

“在线 XR 探针”只列出**本次连接或扫描实际确认**的条目：Wi‑Fi 来自针对最近探针的 `DAP_Info` 应答或 mDNS 扫描应答，USB 来自当前 PnP 设备枚举。若上次探针本轮未发现在线，但扫描找到了当前在线探针，会自动选择其中一个作为当前探针；多个探针同时在线时可以点击卡片切换。

**扫描时的动态状态：**

- 自动连接或扫描一开始，顶部会显示蓝色描边的状态条：旋转指示器 + “正在连接上次探针 …”或“正在扫描 USB 和局域网 XR 探针…” + 每 250 ms 更新的已用秒数 + 红色“重置”按钮。
- 状态条以外的所有卡片、按钮和文字同时变暗并暂时不可点击或聚焦（`inert`）；旧的扫描按钮不会再次触发并发扫描。
- 点击“重置”立即取消本轮的进度状态、丢弃迟到的旧扫描结果并恢复操作，可马上重新扫描。
- 扫描成功后状态条消失，变暗的卡片自动恢复；若未发现探针，则保留明确的离线提示。

**官方集成与维护：**

- 官方集成卡片不再提供“选择 MCU 目标”“连接诊断”或重复刷新按钮。托管副本始终准备已验证的 STM32G4 AP 修正，但具体 MCU 目标由官方 EmberProbe 自己检测。
- 没有在线 Wi‑Fi/TCP 探针时，“准备官方集成”、Wi‑Fi 查询/配置/清除和目标烧录按钮会灰显，悬停说明原因；探针固件升级入口仍可单独打开串口选择。

### 托管 OpenOCD 的版本感知刷新

从 **0.4.0** 起，助手会读取官方已解压运行时的 `BUILD-INFO.json`，比较其中 `buildId` 和 `openocdRevision` 与托管副本的身份；没有 `buildId` 时回退到 `BUILD-INFO.json` 内容指纹及来源目录标记，不用文件时间猜版本。

- 发现官方运行时与托管副本不同，侧栏“官方 EmberProbe 集成”显示琥珀色警告：**官方 EmberProbe 的 OpenOCD 已更新，请重新准备官方集成以刷新托管副本**。
- 只有点击 **准备官方集成** 并在确认框选择“继续准备”才刷新。普通烧录、选择目标、查询、扫描等操作不会在后台擅自替换正在被官方使用的 OpenOCD。
- 刷新过程：把官方运行时复制到同目录临时副本 → 写入助手来源标记 → 将旧托管副本移为备份 → 新副本原子改名为 `openocd` → 清理备份。随后重新生成 `interface/xr-openocd.cfg`，并在新的 `target/stm32g4x.cfg` 上重新补 `-ap-num 0`。官方源文件始终只读。
- 若旧副本正被官方采样/调试占用、无法移开，会报错并提示先停止官方会话和重新加载窗口；旧副本保持原样。若新副本替换失败，会把备份恢复回原位置，不会留下半安装目录。
- 新副本的来源、官方 buildId、OpenOCD revision 和安装时间写在托管目录的 `.xr-probe-bridge-origin.json`；刷新成功后警告消失。若官方扩展尚未解压更新后的运行时，则要等它完成一次自动解压后再次准备。

## 命令


| 命令                           | 用途                                                          |
| ------------------------------ | ------------------------------------------------------------- |
| `XR ProbeBridge: 扫描 XR 探针` | mDNS + USB PnP 扫描；成功后只保留当前实际识别的连接并清理其它历史 |
| `手动添加探针地址`             | 手动添加`host[:port]`                                         |
| `选择当前探针`                 | 仅从本次连接/扫描确认在线的探针中选择                         |
| `准备官方 EmberProbe 集成`     | 复制或按官方 BUILD-INFO 刷新托管运行时、修正 STM32G4 AP、写入 EmberProbe 公开设置 |
| `撤销官方集成设置`             | 恢复上述三个设置在工作区中原有的值                            |
| `查询 XR 探针 Wi‑Fi 状态`     | 厂商命令`0x86/0`：状态、SSID、IP、RSSI                        |
| `配置 XR 探针 Wi‑Fi`          | 厂商命令`0x86/1`：保存 SSID/密码，探针重启网络                |
| `清除 XR 探针已保存的 Wi‑Fi`  | 厂商命令`0x86/2/0xA5`：清除凭据                               |
| `XR 烧录目标固件`              | 使用自己的 OpenOCD 执行`program + verify + reset exit`        |
| `升级 XR 探针 ESP 固件`        | 烧录探针本体，使用 esptool，实验性功能                        |

## 设置


| 设置项                     | 默认值   | 说明                                                                   |
| -------------------------- | -------- | ---------------------------------------------------------------------- |
| `xrProbeBridge.pythonPath` | `python` | 探针固件升级流程中运行`python -m esptool` 所使用的 Python 可执行文件。 |

官方的 `emberprobe.backend`、`emberprobe.openocdPath` 和 `emberprobe.xrdap.spec` 这三个工作区设置只会在用户确认后由 **准备官方 EmberProbe 集成** 写入，并可由 **撤销官方集成设置** 恢复。

## 排障

### 官方采样只有 14–77 Hz，速率提示显示 `Backend: OpenOCD`

这是官方 OpenOCD 轮询，不是原生 XR-DAP。先停止采样。STM32G4 上最常见的阻塞原因是官方内置的 `stm32g4x.cfg` 创建 Cortex‑M 目标时没有写 AP 编号。XR ProbeBridge 的托管副本会改为：

```tcl
target create $_TARGETNAME cortex_m -endian $_ENDIAN -dap $_CHIPNAME.dap -ap-num 0
```

重新执行 **准备官方 EmberProbe 集成**，再开始采样，确认波形窗口左上角显示 `XR-DAP`。在参考环境中完成此修正后，两个变量不限速实测约为 4.8–6.1 kHz。

### 选择“XR-DAP”后仍显示“硬件后端 OpenOCD”

这是正常的。XR‑DAP 是在 OpenOCD 主后端上自动叠加的层，按钮上的硬件后端标签不能证明它已生效。请看波形速率提示中的 `Backend: XR-DAP`，或波形左上角的 `XR-DAP | …Hz`。

### 侧栏显示“实际 20 Hz”，但波形速度很快

侧栏本来就以 20 Hz 为目标；波形窗口有自己的实际速率，以波形窗口显示为准。`emberprobe.sampleFrequencyHz=200` 只是默认值或上限，不是保证吞吐量。“不限速”的实际速度受当前生效的后端限制。

### “已连接调试器”为空 / 显示“接口脚本自行选择设备”

官方只在该列表中枚举本机 USB 探针。TCP/Wi‑Fi 端点由 OpenOCD 接口脚本 `xr-openocd.cfg` 选择，不走这个列表，因此不是连接失败。若使用 USB 模式，原生 CMSIS‑DAP USB 探针应出现在官方列表中；本预览版尚未验证 USB 路径。

### 请求超时或探针忙

停止所有其它占用者：官方采样/调试、另一个 VS Code 窗口、Keil/CLion/Ozone、另一个 OpenOCD。等待后重试；如果仍失败，可给探针重新上电。探针设计上同一时间只允许一个客户端。

### 官方更新后 XR 又变慢了

XR ProbeBridge 把 OpenOCD 复制到自己的存储目录，所以官方重新解压运行时不会立刻擦掉助手副本。从 **0.4.0** 起不要再手动删除托管目录：侧栏发现官方 `BUILD-INFO.json` 与托管副本不一致时会显示琥珀色更新警告，检查输出面板的 XR ProbeBridge 日志后，停止官方采样/调试并重新执行 **准备官方 EmberProbe 集成** 即可安全刷新并重新应用接口与 G4 修正。如果仍使用手动修改过的官方缓存，那不受支持，更新时会被覆盖。

### Wi‑Fi 密码如何处理

密码只存在于输入字符串和 `0x86` 请求字节中，不会写入日志、工作区设置或遥测。扩展没有任何遥测；日志里只记录 SSID 和状态。

## 开发

不需要构建步骤，也没有运行时 npm 依赖：纯 CommonJS，仅使用 Node.js 内置模块。运行：

```powershell
npm test
npm run check
```

`npm test` 会运行离线单元测试，覆盖：解析、DAP TCP 帧编解码、用模拟服务器交换 Wi‑Fi 命令、mDNS 解析、AP 修正幂等性、在临时目录复制并修改托管运行时、esptool 参数、扩展激活流程、重载自动重连与历史清理、扫描重置，以及 Webview 消息白名单。测试不会烧录硬件。

图标以矢量文件 `media/icon.svg` 为唯一源文件。开发环境执行 `npm install` 安装 `@resvg/resvg-js` 后，运行 `npm run icon` 即可重新渲染 `media/icon.png`；该依赖仅用于生成图标，不会打进 VSIX，扩展运行时不需要它。

要在 VS Code 中调试：打开本目录并按 F5（运行扩展），或者打包为 VSIX。正式发布前，请把占位发布者 `local-dev` 替换为你在 Marketplace 注册的发布者 ID。

## 架构

```text
src/extension.js          VS Code 命令、重载自动重连、历史清理、扫描活动状态、操作确认、设置备份
src/probeWebview.js       CSP-hardened WebviewView provider、消息白名单
src/core/viewModel.js     卡片界面的纯数据视图模型（在线/离线/扫描活动语义，不下发历史）
media/probeView.css       卡片、元数据方格、双列操作按钮与主题样式
media/probeView.js        侧栏 Webview 的无依赖渲染与交互
src/core/endpoint.js      探针端点解析 / emberprobe.xrdap.spec 格式化
src/core/protocol.js      DAP-over-TCP 帧编解码 + XR 厂商 0x86 命令
src/core/mdns.js          无第三方依赖的 mDNS 查询/解析
src/core/discovery.js     mDNS/USB/手动地址合并、串口列表
src/core/openocd.js       按 BUILD-INFO 标识托管运行时、临时/备份式刷新、直连接口、AP 修正、烧录参数
src/core/esptool.js       探针 ESP 固件参数构造
src/core/process.js       不经过 shell 的子进程执行与取消支持
```

XR ProbeBridge 不写入 EmberProbe 的私有 `workspaceState` 或状态数据库，只在用户确认后修改公开的工作区设置。

## 许可与归属

原创代码采用 MIT 许可，见 `LICENSE`。XR ProbeBridge 是非官方项目，与 EmberProbe、XRDAP-ESP 的作者没有隶属关系，也未获其背书。

项目图标是重新绘制的原创矢量图：背景由原来的深海军蓝微调为更深的 `#101B36`；两条圆角流线在两枚圆形探针焊盘之间起伏交织，采用青色 → 薄荷绿 → 亮绿渐变，形成简约的“双流信号桥”图案。源文件为 `media/icon.svg`，`media/icon.png` 由 `scripts/render_icon.cjs` 从矢量源渲染；活动栏使用同一图案重新绘制坐标后的单色 SVG。没有描摹或复用参考图的路径。

助手可能为了本地使用而复制用户已有的 OpenOCD 运行时。OpenOCD 以及 EmberProbe 修改过的目标脚本仍受各自许可证约束（OpenOCD 和部分目标脚本为 GPL-2.0-or-later），不会被重新标成 MIT。详见 `THIRD_PARTY_NOTICES.md`。上游项目：

- EmberProbe — https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug （MIT）
- XRDAP-ESP — https://github.com/Jiu-xiao/XRDAP-ESP （Apache-2.0）

## 验收状态

- [X]  解析、帧编解码、模拟 Wi‑Fi 交换、mDNS 解析、AP 修正幂等性、托管运行时复制、烧录参数和激活流程的单元测试。
- [X]  参考环境中的前置人工实验：使用官方 0.9.6 直连 OpenOCD TCP 烧录/校验目标成功；补上 AP 修正后，官方采样从 OpenOCD 回退（约 14–77 Hz）变为 XR-DAP（约 4.8–6.1 kHz）。
- [X]  **Keil_text 实机安装与界面验收（2026-12-27）**：`local-dev.xr-probe-bridge@0.1.0` 已安装，活动栏与全部 12 个命令可见；mDNS + USB PnP 同时发现 Wi‑Fi 与 USB 两个连接；USB/Wi‑Fi 条目可切换为当前探针。
- [X]  Wi‑Fi 查询与厂商命令 `0x86` 实机通过；配置向导能读取并预填当前 SSID，随后取消，没有改网。目标选择、保存恢复点、准备官方集成、撤销设置并再次应用、诊断输出均已实机走通。
- [X]  官方侧栏通过托管的 OpenOCD 副本启动采样，显示 **`XR-DAP | 106.7kb/s | 5925.4Hz`**（两变量，随后正常停止）；托管 `openocd.exe` 也实测直连 TCP 并识别 Cortex‑M4、DPIDR `0x2ba01477`。
- [X]  实机发现并修复通知阻塞命令锁的问题；重建、覆盖安装并重载后，成功通知仍显示时也能立即运行诊断。
- [X]  **0.1.1 离线状态复验**：撤掉探针后重载 Keil_text，界面显示“尚未确认探针在线 / 在线 XR 探针 (0)”，历史地址单独折叠且标注“不计为已连接”；无探针状态下扫描后显示“未发现在线 XR 探针”，诊断确认在线 0 个，Wi‑Fi 查询被明确拒绝而不是访问旧地址。
- [X]  **0.2.0 卡片式侧栏实机验收**：WebviewView 在 Keil_text 正常渲染；重载后显示琥珀色“尚未确认探针在线”卡；点击卡片上的“扫描 XR 探针”经 Webview 消息桥调用扩展命令并回推状态，探针在线时切换为绿色“当前在线探针”，元数据方格、在线探针卡、可用的 Wi‑Fi/维护按钮与折叠历史均正确显示。
- [X]  **0.3.0 自动重连、历史清理与动态扫描实机验收**：探针在线时重载 Keil_text，无需点击任何按钮即自动 `DAP_Info` 重连成功，持久记录只保留当前探针；探针离线时重载，自动尝试失败后自动扫描，侧栏只显示离线提示且没有任何历史卡片；扫描时顶部出现带旋转指示器、动态秒数和红色“重置”的状态条，其余卡片变暗；成功后历史记录被清理、在线卡片恢复。详见 `VALIDATION.md`。
- [X]  **0.4.0 官方 OpenOCD 版本感知刷新实机验收**：0.3.0 托管副本的 BUILD-INFO 为旧构建 `0f231219… / e5888bda…`，官方 0.9.8 为 `42b613a5… / 782e24ef5…`；安装 0.4.0 后侧栏立即提示托管副本过旧，取代原先的“已准备”显示。确认“准备官方集成”后实机把托管副本刷新到新 buildId/revision，重新生成指向当前 `.116` 探针的 `xr-openocd.cfg` 并重新补 `-ap-num 0`；状态由“待检查”变绿色“已准备”，无 `.backup`/`.installing` 残留。失败回滚、占用保护和被动调用不刷新由自动化测试覆盖。
- [ ]  尚未执行会改变设备/网络的操作：Wi‑Fi 保存与清除、自己的目标烧录最终确认、探针 ESP 固件实际烧录。已确认目标烧录文件选择器和探针串口选择器能打开，均在确认前取消。
- [ ]  独立调试适配器（计划中）；USB 自动集成/独立烧录（尚未实现为托管路径）。
- 更细的实机验收记录见 `VALIDATION.md`。
