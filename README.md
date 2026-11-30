# Lumina Piano Studio

**高音质 Windows 桌面钢琴演奏与多轨编排工坊**，基于 **Tauri 2 + Rust 原生音频引擎 + React 19 + TypeScript** 构建。

内置 **Yamaha C5 三角钢琴（Salamander Grand Piano V3，8 力度层调律版）** 与 **GeneralUser GS（128+ 通用乐器）** 双音色引擎，支持低延迟 WASAPI 实时演奏、瀑布流可视化、钢琴卷帘编排、自定义 SFZ/SF2 音色导入以及多格式无损/高码率音频离线渲染导出。

![Lumina Piano Studio 编排室与 88 键钢琴界面](docs/screenshot-arranger.png)

---

## 核心特性

- **原生 Rust 低延迟音频与 MIDI 引擎**
  - **WASAPI 共享低延迟模式**（Windows 10/11 `IAudioClient3` 硬件最小周期，典型 2.7–4.0 ms）与 **WASAPI 独占模式** 自由切换。
  - **原生低延迟 MIDI 键盘输入**（基于 `midir` 零 IPC 直连声卡线程）：支持 USB / 蓝牙电钢即插即用与热插拔自动重连、多档力度曲线（柔和/标准/钢琴+/偏重/固定）、半音移调、MIDI 通道过滤、CC64 延音踏板（含极性反转）、CC67 弱音踏板、弯音轮以及切窗后台看谱演奏。
  - 双采样/合成引擎：多力度 **SFZ 采样器**（支持 FLAC/WAV/MP3/OGG 解码、琴弦共振、击键与踏板机械音）+ **SoundFont 2 (`.sf2`)** 合成器。
  - 支持随时导入第三方 `.sfz` 与 `.sf2` 音色库。
  - 主总线实时 DSP：音色明暗（Tone）、空间混响（Reverb Mix/Size）、琴弦共振（Resonance）、总增益控制及电平表监控。
- **双模式演奏与编排工作流**
  - **演奏模式（Play View）**：88 键钢琴键盘、实时音符瀑布流、电脑键盘映射（半音阶 / 21 键音阶模式）、和弦触发与实时和弦识别、延音踏板控制。
  - **编排模式（Arranger View）**：多轨钢琴卷帘编辑器、分轨音色/音量/声像/静音/独奏管理、延音踏板轨、循环区段、节拍器。
  - **多标签页工程管理**：支持 `.lumina` 工程文件原子保存/读取与本地工作区自动草稿保护。
- **MIDI 与多格式高品质导出**
  - 标准 `.mid` / `.midi` 导入与导出。
  - 离线高精度渲染导出：**24-bit WAV**、**24-bit FLAC**、**MP3 320kbps CBR**、**MP3 V0 VBR**（含软拐点真峰值限幅器，防止 MP3 解码削波）。

---

## 快速使用（Windows 便携版，免安装）

如果你只想直接弹琴或编曲，无需配置开发环境：

1. 前往本仓库的 [Releases 页面](https://github.com/yuedaofenglaii-art/lumina-piano-studio/releases) 下载最新版 `Lumina-Piano-Studio-v0.2.0-Windows-Portable.zip`。
2. **完整解压**压缩包到任意目录（请勿在压缩包内直接双击运行）。
3. 双击 `lumina-piano-studio.exe`（或 `启动 Lumina 钢琴工坊.bat`）即可离线使用。

> **系统要求**：Windows 10 / Windows 11 (64 位)。Windows 10/11 通常已自带 Microsoft Edge WebView2 Runtime；若极少数精简系统提示缺少 WebView2，从微软官网安装即可。

---

## 本地开发与从源码构建

为保持 Git 仓库轻量化（< 2 MB），约 400 MB 的采样音频文件不直接保存在 Git 历史中，可通过一条命令自动从 GitHub Releases 拉取。

### 1. 环境准备

- [Node.js](https://nodejs.org/) >= 20
- [Rust Toolchain](https://rustup.rs/)（含 `cargo` 与 MSVC 构建工具，Windows 推荐安装 Visual Studio C++ Build Tools）

### 2. 安装依赖并拉取内置音色库

```bash
git clone https://github.com/yuedaofenglaii-art/lumina-piano-studio.git
cd lumina-piano-studio

npm install
npm run setup:soundbanks
```

> 若网络受限，也可以从 [Releases](https://github.com/yuedaofenglaii-art/lumina-piano-studio/releases) 手动下载 `lumina-soundbanks-v0.1.0.zip`，解压至 `src-tauri/resources/` 目录。

### 3. 启动开发与构建命令

| 命令 | 说明 |
| --- | --- |
| `npm run app:dev` | 启动 Tauri 桌面开发模式（含 Vite 热更新） |
| `npm run check` | 运行全量校验：`oxlint` + `tsc -b` + `cargo test` |
| `npm run app:build` | 构建 Tauri 正式离线版（开启 `custom-protocol`） |
| `npm run app:portable` | 构建并同步到 `release/Lumina-Piano-Studio-Portable/` |
| `npm run app:portable:zip` | 构建便携版并打包为发布用 `.zip` |

> **注意**：请勿直接运行 `cargo build --release` 来生成离线可执行文件，否则缺少 Tauri `custom-protocol` 会尝试连接开发服务器；请始终使用 `npm run app:build` 或 `npm run app:portable`。

---

## 项目结构

```text
.
├── src/                    # React 19 + TypeScript 前端界面
│   ├── components/         # 钢琴键盘、瀑布流、多轨编排器、侧边栏等
│   ├── musicTheory.ts      # 音阶映射、和弦识别与示例工程
│   └── tauriApi.ts         # Tauri IPC 调用封装
├── src-tauri/              # Rust 后端与原生音频引擎
│   ├── src/
│   │   ├── engine.rs       # 音频主引擎、混音、音色管理与离线渲染
│   │   ├── midi_in.rs      # 原生低延迟 MIDI 键盘输入、力度曲线、踏板与热插拔管理
│   │   ├── sfz.rs          # 多力度 SFZ 采样器（FLAC/WAV 解码）
│   │   ├── sf2.rs          # SoundFont 2 音色解析与合成封装
│   │   ├── wasapi_out.rs   # Windows WASAPI 低延迟共享/独占输出
│   │   ├── dsp.rs          # 混响、音色滤波、共振与主总线 DSP
│   │   ├── sequencer.rs    # 多轨音序器与 MIDI 编解码
│   │   └── audio_export.rs # WAV 24-bit / FLAC 24-bit / MP3 导出
│   └── resources/          # 音色配置与采样资源目录
└── scripts/
    ├── setup-soundbanks.mjs # 一键拉取内置音色包
    └── build-portable.mjs   # Windows 便携版构建与打包脚本
```

---

## 开源协议与致谢

- 本项目源代码基于 [MIT License](./LICENSE) 开源。
- 内置音色库及第三方依赖的完整许可与署名请参见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)：
  - **Salamander Grand Piano V3** — Alexander Holm（[CC-BY-3.0](https://creativecommons.org/licenses/by/3.0/)），SFZ 映射与调律改自 kinwie / Markus Fiedler。
  - **GeneralUser GS v1.471** — S. Christian Collins（GeneralUser GS License v2.0）。
- 特别感谢 **Neon** 在项目整理、开源规范与 GitHub 发布过程中的大力协助。
