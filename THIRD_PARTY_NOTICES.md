# Third-party notices

XR ProbeBridge is an independent, unofficial companion for XR-DAP probes. It is
not affiliated with, endorsed by, or supported by the authors of EmberProbe or
XRDAP-ESP.

The original source code in this repository is licensed under the MIT License
in `LICENSE`.

This repository does not vendor or redistribute third-party binaries or source
code. At runtime the user's machine may contain, and XR ProbeBridge may invoke
or copy for the user's own use:

- **EmberProbe** — MIT License, Copyright (c) 2026 EmberProbe contributors,
  https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug . Official public
  settings are read/updated, and the user's already-extracted OpenOCD runtime
  may be copied into XR ProbeBridge's own storage. The original installation
  is not modified.
- **OpenOCD** (including EmberProbe's modified builds and Tcl target/interface
  scripts) — GPL-2.0-or-later and other licenses recorded in EmberProbe's
  distribution. A copied runtime stays a separate third-party component; it
  is not relicensed as MIT. Its `LICENSE`/`COPYING` and notices should remain
  in place. If a modified OpenOCD or modified GPL script is redistributed,
  comply with the corresponding GPL source and notice requirements.
- **xrdap-ffi / XRDAP-Host** — Apache-2.0. XR ProbeBridge's first release does
  not bundle or call the native library; discovery uses mDNS and USB PnP and
  the TCP protocol is implemented in original JavaScript.
- **XRDAP-ESP** — Apache-2.0 (submodules `libxr` and `XRDAP-Core` also carry
  Apache-2.0 at the checked revisions),
  https://github.com/Jiu-xiao/XRDAP-ESP .
- **esptool** — if the user invokes the optional probe firmware maintenance
  command, it is run from the user's own Python environment. It is not
  bundled.
- **@resvg/resvg-js 2.6.2** — MPL-2.0, used only as a development-time SVG
  renderer by `scripts/render_icon.cjs`. It is not a runtime dependency and is
  not included in the VSIX.
- **@vscode/codicons / VS Code theme icons** — only built-in ThemeIcon identifiers
  are referenced; no icon font files are redistributed.

`media/icon.png` and `media/activity.svg` are original XR ProbeBridge brand
artwork: two round probe pads linked by two interwoven cyan-to-green gradient
ribbon lines on a deep navy `#101B36` background. The vector source is
`media/icon.svg`; `media/icon.png` is rendered from it by
`scripts/render_icon.cjs`. The paths were drawn from scratch and are not taken
from EmberProbe, XRDAP-ESP, or any third-party logo file.

Names such as EmberProbe, XRDAP, XRDAP-ESP and XR-DAP belong to their respective
projects or authors. XR ProbeBridge uses them only descriptively to state
compatibility.
