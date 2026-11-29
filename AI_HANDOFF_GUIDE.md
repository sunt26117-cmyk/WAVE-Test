# Waveform Viewer Pro — 工程架构与 AI 接手速览手册

> 本文档面向接手本项目的工程师或 AI Agent，用于在 **5 分钟内建立完整工程心智模型**，明确入口、模块边界、核心数据契约、构建链路、常见“踩坑点”及高价值优化方向。

---

## 1. 项目定位与技术栈

**Waveform Viewer Pro** 是一个纯前端（离线可用）的**高精度 Web 示波器、电力电子/电机波形分析与 6-MOS 功率热仿真平台**。无后端数据库或服务端运行时依赖（`package.json` 含 `express` 仅作脚手架残留，核心应用完全在浏览器中运行，且可编译为单文件离线 HTML）。

- **语言与构建**：TypeScript（`tsc --noEmit`）+ Vite 8 + `@tailwindcss/vite`（Tailwind CSS v4）+ `tsx`（单元测试）。
- **核心数值与文件依赖**：SheetJS（`xlsx`，Excel 多表解析）、`jszip`、`pako`、Chart/Canvas 自研渲染（主示波器与热仿真均用原生 2D Canvas，FOC 测功台内嵌 React 19 图表）。
- **两套协同工作区**（顶部 Header 切换，通过 `body[data-workspace="scope" | "focDyno"]` 隔离）：
  1. **示波器工作区（`scope`）**：原生 TypeScript + `index.html` 静态 DOM + 自研 Canvas 2D 渲染引擎，集成波形导入、游标测量、FFT、Math、滤波、BLDC 诊断、DPT 双脉冲、动态 SOA、热仿真工作台等工具。
  2. **FOC 测功台工作区（`focDyno`）**：懒加载挂载在 `#focDynoLabView` 中的 React 19 应用（`src/components/focDyno/FocDynoLabApp.tsx`），负责电机参数反演标定、前向工况求解、PMSM 动态仿真，并与示波器及 6-MOS 热仿真联动。

---

## 2. 接手必读：最容易踩坑的 6 个事实

1. **真实入口是 `src/main.ts`，不是 `src/main.tsx` / `src/App.tsx`**
   - `index.html` 第 3512 行加载的是 `<script type="module" src="/src/main.ts"></script>`。
   - 根目录下的 `src/main.tsx` 和 `src/App.tsx` 是初始模板残留，**未参与实际应用运行**，修改它们不会生效。
2. **混合 UI 架构（不要把示波器弹窗当成 React 组件）**
   - 主界面、侧边栏、所有示波器/热仿真/导入弹窗的 HTML 骨架都在 `index.html`（~3515 行）中；事件绑定与状态驱动位于 `src/main.ts`（~4495 行）、`src/engine/uiController.ts`（~6530 行）和 `src/modules/thermalWorkbench.ts`（~5863 行）。
   - 只有切换到「FOC 测功台」时，`ensureFocDynoMounted()` 才会动态加载 `react`、`react-dom/client` 和 `FocDynoLabApp`。热仿真工作台也是在首次打开时由 `ensureThermalWorkbench()` 动态加载。
3. **`npm run build` 会自动联动 Python 包同步与单文件 HTML 打包**
   - `npm run build` 实际依次执行：`sync:python` -> `vite build` -> `generate-single-html.js`。
   - 若修改了 `src/modules/focDyno/python/*.py`（6 个 Python 物理/脚本源码），必须执行 `npm run sync:python` 更新 `src/modules/focDyno/pythonBundle.generated.ts`，**禁止手改 `.generated.ts`**。
   - `scripts/generate-single-html.js` 会把所有 JS/CSS chunk 内联，生成以下交付产物（**均勿手动编辑**）：
     - `dist/waveform-viewer-standalone.html`
     - `public/waveform-viewer-standalone.html`
     - `public/waveform-viewer-offline.json`
     - `waveform-viewer-pro.html`（仓库根目录）
4. **CSS 与三套主题体系（注意新旧样式并存）**
   - 默认主题为 `daylight`（浅灰工程主题），另支持 `obsidian`、`midnight` 两套深色主题，通过 `html[data-theme="..."]` + CSS 变量驱动（定义于 `src/index.css` 与 `src/modules/themeManager.ts`）。
   - Tailwind v4 配置了 `@source not "../public"`, `"../dist"`, `"../waveform-viewer-pro.html"` 以避免扫描单文件产物卡死。
   - 新增或改造 UI 请使用语义 token（`bg-chassis`、`bg-panel`、`bg-elevated`、`bg-well`、`bg-input`、`text-fg`、`text-fg-secondary`、`text-fg-muted`、`text-accent`、`border-line` 等）及 `var(--ok / --warn / --danger)`；**注意** `index.html` 中部分早期工具弹窗（如 `#compareModal`、`#filterModal`）仍残存硬编码深色类（如 `bg-[#12161c]`、`text-slate-300`），如果优化外观建议逐步统一到语义 token。
5. **非均匀采样与物理量严谨性（Fail-Closed 原则）**
   - 工程支持 SPICE 变步长仿真导出（`.raw` / `.txt`）、带时间缺口（gap）的实测波形。**绝不能假设采样率恒定**，时间轴统一用 `Float64Array`（单位：秒 `s`），幅值用 `Float32Array`。
   - 多个模块（测量、FFT、滤波、Compare、Golden 容差、6-MOS 稳态热求解）均有严格的 `gap` 检测、单调性清洗（`sanitizeMonotonicChannel`）、单位量纲校验与 Fail-Closed 保护（`docs/` 下有大量工程审计与物理边界约定）。
6. **AI Studio / Iframe 运行约束**
   - `vite.config.ts` 中 `DISABLE_HMR=true` 时关闭文件监听与 HMR。
   - 不要引入 `window.alert` / `window.confirm` / `window.open`（使用 `app.showToast(...)` 或页内模态框）。

---

## 3. 目录结构与核心模块地图

```text
/
├── index.html                      # 主壳层 + 全部示波器/导入/诊断/热仿真弹窗 DOM (~3515行)
├── waveform-viewer-pro.html        # [生成物] 根目录离线单文件 HTML
├── package.json                    # 脚本：dev / build / lint / test / sync:python
├── scripts/
│   ├── sync-python-bundle.mjs      # 将 src/modules/focDyno/python/*.py 打包进 TS
│   └── generate-single-html.js     # 将 dist/* 内联为离线单文件 HTML 与 JSON
├── docs/                           # 工程审计报告、12V 稳态规范、UI 优化简报等设计文档
└── src/
    ├── index.css                   # Tailwind v4 入口 + 三套主题 CSS 变量 + 抽屉/弹窗布局样式
    ├── main.ts                     # [真实应用总入口] 实例化 OscilloscopeApp 并绑定全量 DOM 事件 (~4495行)
    ├── types/models.ts             # 核心数据结构：WaveformChannel, TabState, SamplingMetadata 等
    ├── utils/html.ts               # escapeHtml / escapeCsvCell
    │
    ├── engine/                     # 示波器核心引擎
    │   ├── uiController.ts         # OscilloscopeApp 主控制器：标签页、交互缩放、CSV弹窗、工具路由 (~6530行)
    │   ├── canvasRenderer.ts       # HTML5 Canvas 2D 绘制：网格、波形抽稀绘制、游标、FFT/XY、触发 (~2848行)
    │   └── session.ts              # .graphx 工程文件序列化与反序列化
    │
    ├── parsers/                    # 数据解析层
    │   ├── csvParser.ts            # CSV/TXT 智能表头检测、时间单位、原始行抽稀与重采样
    │   ├── excelParser.ts          # SheetJS 多工作表预览(前100行)、日期时间解析、列规则同步
    │   ├── wfmParser.ts            # 示波器二进制 .wfm 解析
    │   └── ltspiceParser.ts        # LTspice .raw 二进制与多步仿真 .txt 解析
    │
    ├── modules/                    # 算法、专业工作台与界面控制器（纯前端可测逻辑为主）
    │   ├── [窗口与基础壳层]
    │   │   ├── themeManager.ts     # 3套主题预设与 WCAG AA 文本对比度自适应
    │   │   ├── draggableModals.ts  # 弹窗拖拽、画布区最大化、停靠开关、z-index 分层管理
    │   │   ├── toolDrawer.ts       # 右侧停靠抽屉 (#toolDrawerContainer) 管理
    │   │   ├── presetManager.ts    # 示波器通道/视图预设存取
    │   │   └── ltspiceWatcher.ts   # LTspice 文件定时/触发重载监听
    │   │
    │   ├── [导入预配置与多波对比]
    │   │   ├── excelImportModal.ts     # Excel 多表导入弹窗控制器 (main / compare / batch 模式)
    │   │   ├── captureImportModal.ts   # WFM / RAW / LTspice 多步通道与采样率设置弹窗 (compare)
    │   │   ├── compareImportHelpers.ts # Compare 配置指纹去重、标签消歧、采样/重采样封装
    │   │   ├── excelTimeAlignment.ts   # 多表/多文件合并时间轴对齐策略 (auto-best/preserve/align-start)
    │   │   ├── waveformCompare.ts      # 多波对比对齐(首样本/边沿/峰值/互相关)、RMS/MAE/Golden容差
    │   │   └── temporalCompare.ts      # 连续时间支持度与时间覆盖率严谨评估
    │   │
    │   ├── [信号处理、缩放与测量]
    │   │   ├── oscilloscopeScale.ts    # 1-2-5 刻度尺、动态 Y 轴、多视图边界计算
    │   │   ├── cursorEngine.ts         # X / Y / X+Y / Track 游标锚定与追随波形计算
    │   │   ├── decimator.ts            # 显示抽稀 (MinMax / LTTB)
    │   │   ├── resampler.ts            # 统一线性重采样（保留 gap 为 NaN）
    │   │   ├── timeDecimator.ts        # 按目标采样间隔抽取真实原始行（不插值）
    │   │   ├── qualityCheck.ts         # 采样间隔均匀性、抖动 RMS、缺口(gap)审计
    │   │   ├── trigger.ts / autoSet.ts # 触发点定位与自动刻度
    │   │   ├── mathParser.ts           # Math 表达式解析与 SI 单位代数运算
    │   │   ├── filter.ts / filterWorkbench.ts # IIR/FIR/SOS 实时预览与滤波工作台
    │   │   ├── fft.ts                  # Radix-2 FFT 与窗函数/谐波分析
    │   │   ├── measurements.ts         # 21+ 项自动波形测量（抗振铃/米勒平台/时间加权）
    │   │   ├── waveformEditor.ts       # 通道 Δt 平移、增益/偏置、局部编辑与撤销对比
    │   │   ├── anomalyScanner.ts       # 异常脉冲/毛刺扫描与 Golden 包络评估
    │   │   ├── transforms.ts           # Clarke (αβ) / Park (dq0) / 瞬时功率 P(t)
    │   │   ├── xyAnalysis.ts           # XY 李萨如圆度拟合与相位差计算
    │   │   ├── batchAnalyzer.ts        # 多文件批量自动测量
    │   │   └── exporter.ts / reportExporter.ts # 切片 CSV/JSON、复合 PNG、HTML 工程报告导出
    │   │
    │   ├── [电机诊断与开关器件分析]
    │   │   ├── bldcAnalysis.ts         # 三相平衡、霍尔六步换相、PWM 死区与振铃、6× 转矩纹波
    │   │   ├── motorAnalysis.ts        # 转速估计、电角度、双通道相位差
    │   │   ├── singleShuntRecon.ts     # 单电阻采样相电流重构
    │   │   ├── dptAnalyzer.ts          # 双脉冲测试 (DPT) Eon/Eoff/Eoss/Qrr/Vds_max 提取
    │   │   └── dynamicSoa.ts           # 动态安全工作区 (SOA) 轨迹评估
    │   │
    │   ├── [热仿真工作台 & 6-MOS 物理内核]
    │   │   ├── thermalWorkbench.ts     # 5-Tab MOS 热仿真工作台控制器（热阻/损耗/SOA/FOC/DPT）(~5863行)
    │   │   ├── thermalEngine.ts        # Cauer/Foster 热网络反演、损耗剥离与瞬态热计算 (~3620行)
    │   │   ├── focThermal.ts           # phase 2 FOC 6-MOS 热引擎聚合导出入口
    │   │   ├── focThermal/*            # 拆分后的子模块：types, lossModel, thermalNetwork, steadySolver, transientAndSweep, missionAndDerating
    │   │   └── focMosDeviceProfiles.ts # 器件库预设（如 BUK7Q6R0-40H、Nexperia Qr 等参数模型）
    │   │
    │   └── [FOC 测功台算法内核 & Python 镜像]
    │       └── focDyno/                # motorPhysics, dynoCalibrator, dynamicPmsm, thermalExporter, scopeBridge, demoData, python/*
    │
    ├── components/focDyno/             # React 19 FOC 测功台 UI（Tab1~Tab4 + SidebarParams + Charts）
    └── tests/testSuite.ts              # 应用内可点击运行的自检测试集（50+ 项核心算法校验）
```

---

## 4. 核心数据模型与关键业务流

### 4.1 核心状态模型（`src/types/models.ts`）
- **`TabState`**：代表示波器顶部一个标签页，包含 `channels: Record<string, WaveformChannel>`、`drawOrder: string[]`、`view: { startIndex, endIndex, fMin?, fMax? }`、`cursors`（`mode: 'off' | 'x' | 'y' | 'xy' | 'track'`）、`plotMode`（`time | frequency | xy`）、`fftOptions`、`triggerConfig`、`separateView` 等。
- **`WaveformChannel`**：
  - `t: Float64Array`（必须严格非递减、单位秒 `s`），`v: Float32Array`。
  - `rawT` / `rawV` 保存原始采样以便撤销或重采；`metadata: SamplingMetadata` 记录采样质量、gap 索引、来源真实性（`dataProvenance`）。
  - `timeShiftSec` / `timeShiftBaseT` 用于实时的水平 `Δt` 拖拽与多波对齐。

### 4.2 三条核心交互链路

1. **文件导入两条链路（主窗口打开 vs 多波对比导入）**
   - **主窗口（`uiController.ts -> handleFiles`）**：打开为新标签页、合并同屏或追加到当前屏（Excel 走 `excelImportModal(mode='main')`，CSV/TXT 走 `showCsvImportModalBatch`，WFM/RAW/Stepped-TXT 直接建 Tab）。
   - **多波对比（`main.ts -> runCompareFileImportFlow`）**：无论点击 `＋导入文件` 还是直接将文件拖入 `#compareModal`，**所有格式一律先弹出设置框**（Excel -> `excelImportModal(mode='compare')`；CSV/1-run TXT -> `openCsvImportModalForCompare`；WFM/RAW/Stepped-TXT -> `captureImportModal`），确认后直接进入 `compareQueue` 与 `#cmpRefSelect`，不新建主标签页；且按 `文件指纹 + Sheet + 通道 + 时间单位 + 采样率 + 重采样` 做精细去重。
2. **FOC 测功台 ↔ 热仿真 ↔ 示波器联动**
   - 在 `FocDynoLabApp` 中：Tab1（测功台标定）→ Tab2（正逆向工况估计）→ Tab3（`Tab3ThermalExport` 导出稳态工况或切换示波器波形）→ `onSendToSixMosThermal` 切换到示波器工作区并调用 `thermalWorkbench.loadExternalFocAnalysis(payload)` 写入热仿真 FOC 参数并自动求解。
   - 在热仿真工作台内：Tab1（热阻网络反演）和 Tab5（DPT 开关损耗表/LUT）也可向 Tab4（BLDC FOC 6-MOS）供数。
3. **弹窗层级、拖拽与 `Esc` 优先链**
   - `draggableModals.ts` 维护两档 z-index：普通/宽屏工作台（`60~98`）与前景导入配置框（`csvQualityModal` / `excelImportModal` / `captureImportModal`，`105~132`），`#scopeToast` 在 `z-[140]`。
   - 宽工作台支持浮动居中、画布区全屏（`is-canvas-maximized`）以及视口 `>= 1680px` 时停靠到右侧 `#toolDrawerContainer`。
   - 全局 `Esc`（`uiController.ts`）按确定性优先级关闭：画布右键菜单 -> Capture/Excel/CSV 导入弹窗（触发完整的清理回调与内存释放）-> 当前绘制工具归位 -> 右侧抽屉 -> 最顶层浮动弹窗 -> `fitView()`。

---

## 5. 开发命令与验证体系

| 命令 | 用途 | 备注 |
|---|---|---|
| `npm run dev` | 启动 Vite 开发服务器（端口 3000） | `0.0.0.0:3000` |
| `npm run lint` | TypeScript 全量类型检查 | 运行 `tsc --noEmit` |
| `npm test` | 运行全部 15 个单元测试套件（`tsx --test`） | 当前覆盖 190+ 项核心算法与导入测试，使用 Node 原生 `node:test` + `node:assert/strict`（**非 Jest/Vitest**） |
| `npm run check:python` | 校验 `pythonBundle.generated.ts` 是否与 `.py` 源码同步 | 修改 Python 文件后必查 |
| `npm run build` | 同步 Python 包 + Vite 打包 + 生成离线单文件 HTML | 会更新根目录与 `public/` 下的产物 |

> **测试框架提示**：新增测试请使用 `import test from 'node:test'` 与 `import assert from 'node:assert/strict'`，并将新测试文件路径加入 `package.json` 的 `"test"` 脚本中。此外 UI 内核还有一套运行时自检 `src/tests/testSuite.ts`。

---

## 6. 当前可重点优化的方向（建议切入点）

若下一步计划由 AI 进行系统性优化，推荐按收益与风险从低到高切入：

1. **大文件模块化拆分（降低上下文成本与耦合度）**
   - `src/engine/uiController.ts`（6530行）、`src/modules/thermalWorkbench.ts`（5863行）、`src/main.ts`（4495行）和 `index.html`（3515行）体量偏大，其中事件绑定、DOM 模板渲染与业务状态混写较多，可按工具模块（如 Measure / Compare / Cursor HUD / FOC Workbench Tabs）逐步抽离成独立控制器或模板模块。
2. **热仿真工作台与 FOC 测功台 UX 优化（已有现成调研简报）**
   - 详见 `docs/UI_OPTIMIZATION_BRIEF_CN.md`：包含双栏参数/结果布局、统一按钮层级、全局通道映射条、数据可信度徽标及测功台→热仿真交接状态感知增强等明确方案。
3. **双主题（浅灰/深色）样式一致性收敛**
   - 迁移 `index.html` 中遗留的硬编码 `#0c0f13` / `#12161c` / `text-slate-*` 工具弹窗（如对比弹窗、滤波弹窗、BLDC 弹窗、Math 弹窗）为 `src/index.css` 中定义的语义 token，消除浅色模式下的混合拼接观感。
4. **大数据量性能与渲染优化**
   - 针对百万级采样点与多通道连续缩放场景，可重点排查 `canvasRenderer.ts` 与 `thermalEngine.ts` 中的主线程同步计算/数组拷贝热点，评估将重度滤波、FFT、DPT、大文件 CSV/Excel 解析下沉至 Web Worker（同时需留意 `generate-single-html.js` 单文件离线构建的兼容约束——离线 HTML 无法依赖外链 Worker 脚本文件，若用 Worker 需采用 Blob/Inline Worker 模式）。
5. **清理模板冗余文件**
   - 核实确认无外部引用后，清理未使用的 `src/main.tsx` / `src/App.tsx` 与旧测试日志目录（如 `TEST_LOGS_ROUND7`、`TEST_LOGS_ROUND10`）以保持仓库整洁。
