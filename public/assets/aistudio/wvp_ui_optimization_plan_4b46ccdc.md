# Waveform Viewer Pro — 界面与操作逻辑优化方案

> 范围：只改布局、视觉、交互、窗口管理；不碰解析/算法/热仿真/测量公式。
> 依据：已阅读简报清单内的文件（`index.html`、`index.css`、`toolDrawer.ts`、`draggableModals.ts`、`uiController.ts` 的事件与软键段、`main.ts` 的工作区切换、`excelImportModal.ts`、两个 workbench、FOC 全部 React UI），数字均为实测 grep 结果。

---

## 0. 核心诊断（先看这 6 条）

| # | 发现 | 证据 | 影响 |
|---|---|---|---|
| 1 | **语义 Token 已建好但几乎没人用** | `index.css` 定义了 `.wvp-btn / .wvp-btn-primary / .wvp-seg-*` / `.surface-*` / `.text-theme-*`，在 HTML/TS/TSX 中**使用次数 = 0** | 所有界面靠 `html:not(.dark) .bg-\[\#12161c\]{…!important}` 之类约 **350 行覆盖规则**（`index.css` L450–L850）硬翻色 |
| 2 | **硬编码暗色类泛滥** | `index.html` bg-[#…] 719 / text-slate 649 / border-[#…] 612；`main.ts` 79/108/85；`uiController.ts` 36/73/24；`thermalWorkbench.ts` 14/30/21 | 新增任何组件都要再补覆盖规则；`body` 仍写死 `bg-[#0c0f13]`，`html` 却是 `bg-[#eef2f6]` |
| 3 | **JS 直接改写整串 className 切换激活态** | `.className =` 赋值：main.ts 30、uiController 20、filterWorkbench 7、thermalWorkbench 34（如 `switchWorkspace`、`switchTab`、`setToolBtnStyle`、`showToast`） | **这是换 Token 的前置阻塞点**：不先抽象“激活态”，改 HTML 类名会被 JS 覆盖回去 |
| 4 | **右侧空间被两套面板争抢** | 右控制面板固定 312px + 工具抽屉 360–820px（默认 420）。<1520px 时抽屉打开会**整块隐藏**右面板（`AUTO_COLLAPSE_BREAKPOINT_PX`），此时 V/div、偏移、Δt、游标控件全部不可达 | 1366 屏：312+420 后画布只剩 ≈634px；折叠后通道调节又要多步 |
| 5 | **窗口体系无统一规范** | 19 个 `.modal-overlay`：padding p-4/p-5 混用、边框色 `#2c3543` vs `#222933`、z-index 50/60+/75 混用、无 `role=dialog`/`aria-modal`/焦点陷阱、Esc 有两处重复处理（`uiController.ts` L2148 与 `draggableModals.ts` L229）、浮窗位置/抽屉宽度不持久化 | 体验不一致、键盘/无障碍缺失、易 z-index 冲突 |
| 6 | **反馈系统单薄** | 全局仅 1 个 `#scopeToast`，新消息覆盖旧消息，固定 3.6s；`success` 全项目仅用 1 次；中英文混用（thermal 113 次调用中英夹杂）；**无任何破坏性操作确认/撤销入口**（清空标注、清空测量） | 用户易漏看错误；重要提示一闪而过 |

其他值得记的细节：
- 根节点 `<html class="select-none">`：测量卡片、游标读数、状态栏数值**无法选中复制**。
- FOC 工作区切换时，顶栏的文件标签、`打开文件`、`LTspice 监听`、`导出` 仍然显示，但对 FOC 无意义（`switchWorkspace` 只切换了 `scopeMain/dynoView/togglePanelBtn`）。
- 画布右键：`contextmenu` 被 `preventDefault`，右键拖拽=框选缩放，**没有右键菜单**。
- `Esc` 在无工具时会触发 `fitView()`（L2215–2220），属于意外的“破坏当前视口”行为。
- 简报写“热仿真 6 个子标签”，实际代码是 5 个（deconv/loss/soa/foc/dpt）。

---

## 1. 信息架构与主工作区布局

### 1.1 顶栏（40px）重排

当前：Logo｜工作区切换｜标签页 ‖ 打开文件｜LTspice 监听条｜主题下拉｜工具▾｜导出▾｜收起面板（标签多时被挤压）。

目标结构：

```
[Logo] [示波器|FOC] │ 文件标签（flex-1 min-w-0，可滚动 + 溢出下拉“全部标签 ▾”） │ [⌘ 命令面板 Ctrl+K] [打开▾] [导出▾] [⚙]
```

- `打开▾` = 主按钮（`#loadBtn`）+ 下拉：LTspice 监听（`#watchLtspiceBtn`）、从剪贴板粘贴。LTspice 的 `重载 / 自动 / 实时` 三件套（`#reloadLtspiceBtn` `#ltspiceAutoWrap` `#ltspiceWatchBadge`）**仅在监听中**才在顶栏出现一个紧凑徽章“● 实时”，点击展开选项。
- `⚙` 菜单：主题（保留 `#themeSelect`，放进菜单里）、密度（紧凑/标准）、收起右面板（`#togglePanelBtn` 保留 id）、工具类入口（批量测量/预设/自检/快捷键）。
- **按工作区上下文显示**：切到 FOC 时隐藏文件标签、LTspice、示波器导出，显示 FOC 自己的“载入 Demo / Python 源码包 / 导出”。实现点：`main.ts: switchWorkspace()` 增加 `document.documentElement.dataset.workspace = target`，CSS 用 `[data-workspace="focDyno"] .scope-only{display:none}`。
- **命令面板（Ctrl+K）**：索引所有已有按钮（读取带 `data-cmd` 的元素 → 触发 `.click()`），19 个工具、导出项、主题切换一键直达；零业务风险，大幅缩短“找功能”路径。

### 1.2 工具栏：2 行 → 1 行 + 弹出选项

低频项下沉，节约约 32px 画布高度，且 1366 宽也不换行：

| 分组 | 保留在栏上 | 下沉位置 |
|---|---|---|
| 时基 | H − / 读数 / +、◀ ▶ | 采样率/点数读数保留 `xl` 以上显示 |
| 视图 | 时域/FFT/XY；叠加/分栏 | — |
| 绘制 | — | **“显示 ▾”弹层**：连线/插值/散点/线+点；峰谷/LTTB（仅当点数 >10k 时才在弹层里亮起，其余灰显并说明原因） |
| 分析 | 测量(n)、+数学、多波对比、滤波、MOS 热仿真、分析▾ | — |
| 标度 | **“适配 ▾”分裂按钮**：主动作=全局适配(F)，下拉=自动设置(A)、同量纲对齐(U)、单通道适配 | — |
| 缩放/历史 | 框选缩放(Z)、↶ ↷ | — |
| 标注 | “标注 ▾”：标点/文本/框测 | **“清空标注”移入下拉并加撤销 Toast**，避免与“标点”相邻误触 |

所有按钮 **id 不变**，只是换父容器；弹层里的按钮继续被原事件绑定。

### 1.3 右侧：把“右面板 + 抽屉”合并为**单一右 Dock**（推荐方案 A）

问题根源：两套面板都在右侧，职责重叠。方案：

```
┌ 右 Dock（单列，默认 320px，可拖 280–560）────────────────┐
│ 固定页签：[通道] [游标] [频谱/XY*] [信息]  │ 工具页签：[测量×][滤波×]… │
│ （*仅在 FFT/XY 模式出现）                                  │
└───────────────────────────────────────────────────────────┘
```

- 固定页签 = 现有 `#rightControlPanel` 的 4 段内容（垂直控制 / 游标 / FFT·XY / 数学+对比组 / 采样信息），原 id 全部保留，只是被分页而不是纵向堆叠（目前需滚动才看到游标和采样信息）。
- 工具页签 = 现有 `toolDrawer` 的 tab 机制（复用 `ToolDrawerController`），与固定页签同一条 tab strip。
- **Split-2 保持**：上下两个页签同时显示（如 通道 + 测量），解决“边看通道边调滤波”。
- 响应式断点：

| 视口宽 | 行为 |
|---|---|
| ≥1760 | Dock 320 + 工具页宽按 `PREFERRED_TOOL_WIDTHS` 自动扩展（≤44vw） |
| 1366–1759 | Dock 默认收窄到 288；工具页签打开时 Dock 扩到工具所需宽度，**不再隐藏通道控制**，因为通道页签仍在 tab strip 内一键切回 |
| <1366 | Dock 变为覆盖式抽屉（`position:absolute`，不挤压画布），点击画布空白处收起 |

- **回退方案 B（低风险）**：不合并，只把 `AUTO_COLLAPSE` 的行为从“整块隐藏右面板”改成“右面板收成 40px 图标栏 + 软键条弹层承载 V/div/偏移/Δt”。见 §3.1。

### 1.4 底部

- **测量条** `#measurementStripBar`：保留，增加“+”快速添加（从下拉选常用项）、卡片 ✕ 单项删除、悬停卡片时在画布上高亮对应窗口；“清空”按钮改 danger 弱样式 + 撤销 Toast。范围下拉（视口/游标/全部）已存在，保持。
- **通道软键条**：升级为通道的“主入口”（见 §3.1）。
- **状态栏** `#statusBarContent`：承接“低重要度提示”（见 §4.3），并去掉 `select-none`，`#hoverInfoReadout` 可选中。

---

## 2. 窗口 / 抽屉 / 弹窗体系规范

### 2.1 三层分级（对 19 个窗口逐一归类）

| 层级 | 行为 | 归属 |
|---|---|---|
| **A. 右 Dock 页签**（默认停靠，可弹出悬浮） | 与波形并行使用、需要反复调参 | measureModal、filterModal、mathModal、phaseModal、anomalyModal、waveformEditModal、cropExportModal、transformModal、motorModal、presetModal |
| **B. 宽工作台**（居中、可最大化/还原、记忆尺寸） | 需要大面积表格/图表、独占注意力 | compareModal、bldcModal、batchModal、thermalModal |
| **C. 小对话框**（居中、模态、焦点陷阱） | 一次性输入/确认/参考 | textAnnotationModal、testSuiteModal、shortcutsModal（建议从 Dock 移到 C：属于只读参考，不应占 Dock 页签） |
| **导入向导**（专用，见 §2.3） | — | csvQualityModal、excelImportModal |

> 注意：`toolDrawer.ts` 里 compare/bldc/batch/thermal 仍有 `PREFERRED_TOOL_WIDTHS`（560–680），说明它们技术上可停靠，但 HTML 标成 `tool-wide-modal`。规范后以 B 层为准；Dock 里不再提供它们的“停靠”按钮，避免 680px 工具把画布挤没。

### 2.2 统一窗口骨架与行为（`index.css` + 小型 `modalManager.ts`）

1. **骨架类**：`.wvp-dialog / -header / -body / -footer`；统一 `p-4`、圆角、边框 `var(--border-strong)`、阴影 `var(--shadow-modal)`；footer 固定按钮顺序 **[取消] … [次要] [主要]**。
2. **ModalManager（栈）**：集中处理 Esc（只关最顶层）、焦点陷阱、关闭后还原焦点、`role="dialog" aria-modal="true" aria-labelledby`。删除 `uiController.ts` L2148–2160 与 `draggableModals.ts` L229–241 的重复 Esc 逻辑，统一走它。关闭不再直接 `style.display='none'`，改调用各模块自己的 close（避免绕过业务清理，如 `excelImportModal.closeAndRelease`）。
3. **z-index Token**：`--z-dock:40; --z-wide:50; --z-float:60; --z-dialog:70; --z-toast:90; --z-drag:100`，替换硬编码 50/60+/75。
4. **持久化（localStorage，仅 UI 状态）**：Dock 宽度、各页签偏好宽度、是否 Split、悬浮窗位置/尺寸、上次打开的 Dock 页签。
5. **指针事件**：抽屉拖拽、弹窗拖拽从 `mousedown/mousemove` 改 `pointerdown` + `setPointerCapture`（支持触控笔/触屏，避免鼠标移出窗口丢事件）。
6. **thermalModal**（1115 行 HTML、94vw×90vh）：加“最大化/还原”，子标签条改为 `role=tablist`、可方向键切换；子标签切换改用 `data-active`（见 §4.2）。

### 2.3 导入向导统一（`#csvQualityModal` ↔ `#excelImportModal`）

目前的差异（实测）：

| 项目 | CSV | Excel |
|---|---|---|
| 布局 | 单列，max-w-4xl | 左 Sheet 清单 w-64 + 右检视，max-w-6xl |
| 标签语言 | 中文（时间单位/采样率） | 英文大写（Header Row / Sample Rate Override）+ 中文夹杂 |
| 采样率预设 | 10 档（1 GSa/s→1 kSa/s，带周期提示） | 仅 4 档（1k/10k/100k/1M） |
| 表头行/首数据行 | 无（仅只读显示） | 有 |
| 导入方式 | 下拉 merge/separate/append | 分段切换 Separate/Merge（无 append） |
| 取消 | 仅右上 ✕ | ✕ + 底部“取消” |
| 预览 | 8 行，text-xs | 更多行，表头高亮、忽略列变灰、整列“全表忽略” |
| 校验反馈 | `csvAuditSummaryRow` | `xlsAuditBanner` + Toast |

统一方案（**只统一 UI 外壳，各自逻辑与 id 保持**）：

```
┌ 导入数据  ·  文件/工作表 N 项                                       ✕ ┐
│ ┌ 左：来源列表 ─────┐ ┌ 右：配置 + 预览 ───────────────────────────┐ │
│ │ 文件(CSV 可多个)   │ │ ① 解析：表头行 / 首数据行 / 分隔符(CSV只读) │ │
│ │ └工作表(Excel)     │ │ ② 时间轴：列 / 单位 / 采样率(共享 10 档预设)│ │
│ │ 全选/数值/清空     │ │ ③ 列角色：时间/通道/忽略（预览表头内）      │ │
│ │                   │ │ ④ 合并：独立标签 / 合并 / 追加             │ │
│ │                   │ │ 审计横幅（共用样式：通过✓/警告⚠/错误✕）     │ │
│ │                   │ │ 预览表（同一渲染函数）                      │ │
│ └───────────────────┘ └────────────────────────────────────────────┘ │
│ ☐ 记住本次设置         [取消]            [按原始加载]  [加载并重采样] │
└──────────────────────────────────────────────────────────────────────┘
```

落地要点：
- 抽出 `src/modules/importWizardShell.ts`（纯 UI：骨架、审计横幅、预览表渲染、预设下拉），CSV 与 Excel 都调用；CSV 单文件时左栏折叠为顶部一行，显示“文件名 · 行数 · 分隔符”。
- **全部中文化**并统一术语表：表头行、首数据行、时间列单位、采样率覆盖、导入方式。
- **采样率预设用同一份 10 档**；CSV 的“表头行/首数据行”以“高级 ▸”折叠区提供（若当前解析层不支持手动指定，则先只读展示，**是否开放需你确认**，因为牵涉解析逻辑）。
- 导入方式：Excel 是否补 `append` 属于业务能力，**本方案不改**；UI 上保持两者各自可用项，但用同一控件样式（分段按钮）。
- **“记住本次设置”**（localStorage）：时间单位、采样率预设、合并方式；拖入文件后可 `Enter` 一键“加载”，高频导入从 3–4 步降到 2 步。
- 统一取消路径：底部 [取消] + ✕ + Esc（走 ModalManager）。
- 保留 id：`csv*`（含 `csvCancelBtn csvLoadResampleBtn csvModalSubtitle csvMultiFileBar csvAuditSummaryRow`）与 `xls*`（`xlsCloseTopBtn xlsCancelBtn xlsPrimaryConfirmBtn xlsMultiFileBar xlsAuditBanner xlsModalSubtitle`）。

---

## 3. 操作逻辑与高频动线

### 3.1 通道：软键条升级为主入口

现状：点击软键仅“选中”，改 V/div / 偏移 / Δt 需去右面板（<1520 且抽屉开时还不可达）。

- **软键点击**=选中（保持）；**双击或点 ▾**=弹出“通道快捷面板”（popover）：开/关、DC/AC、反相、颜色、V/div（− 下拉 +）、偏移（± 归零）、Δt（± 对齐 归零）。内容复用现有控件元素（移动 DOM 或同 handler 复制），**1 次点击到达**。
- **软键右键菜单**：显示/隐藏、改色、单通道适配、设为游标通道、设为 XY 的 X/Y、对齐到主通道 Δt、添加测量▸（Vpp / 频率 / RMS / 占空比…）、移除（数学通道）。
- 软键卡片信息分层：第一行 `CH1 名称`（保持），第二行刻度/耦合/偏移（保持），Δt 与反相用小徽章；超出宽度时折叠第二行为 tooltip，避免 8 通道横向滚动。
- 键盘：保留 `1–8` 切换，新增 `[` / `]` 上/下一个通道、`V` 显示/隐藏当前通道。

### 3.2 画布交互

| 动作 | 现状 | 优化 |
|---|---|---|
| 右键 | 仅右拖=框选；右键单击无反应 | **右键单击（移动 <4px）弹上下文菜单**：加标点/文字、在此放游标 X1/X2、复制此处 T/V、适配全局、导出当前视图；右拖仍为框选，二者靠位移阈值区分（`handleMouseDown` 记录起点，`handleMouseUp` 判断） |
| Y 轴左缘拖拽=偏移，双击=归零 | 已有但不可发现 | 悬停该区域显示 `ns-resize` 光标 + 轻量高亮条；首次使用显示一次性提示（存 localStorage） |
| 水平移动该通道 Δt | 仅右面板 | **Alt+左拖**画布=平移活动通道 Δt（Shift=10×、靠近其他通道边沿时吸附）；调用已有 Δt setter，松手压一次撤销快照 |
| Esc | 无工具时 `fitView()` | 改为：有工具→回到平移；否则**仅取消选择/关浮层**，不再自动改视口（视口复位用 F / 双击） |
| 粘贴 / 拖入 | 有 | 拖入时的高亮覆盖层用 `--accent` 统一；多文件拖入显示数量 |

### 3.3 游标 ⇄ 测量 ⇄ Δt/对比 联动最短路径

1. 游标模式：保留 5 段分段控件，新增 **`C` 循环切换** 关闭→X→Y→X+Y→追踪（现 `T` 仅在 off/xy 间切换，保留）。
2. 游标读数网格每个值可点击复制（`select-text`）。
3. 游标区间 → 测量：游标页签增加“**测量此区间**”按钮：设 `#stripMeasGateSelect=cursors` 并打开测量页签。（现需：开游标→点测量→打开设置→改范围，≥4 步；优化后 1 步。）
4. FFT/XY 的“数据范围”（视口/游标/全部）与测量条范围**同一份下拉组件、同一文案**，并在画布上用淡色带标出当前统计窗口。
5. 对比：多波对比组在 Dock 的“通道”页签顶部以折叠卡片展示；软键“组徽章”点击=聚焦该组；Δt 对齐按钮（对齐/归零）在通道快捷面板与对比工作台使用同一文案。

### 3.4 其他

- **撤销可达**：undo/redo 按钮已有；所有“清空/移除”操作统一走“Toast + 撤销”（利用已有 `pushUndoSnapshot`），**不增加确认弹窗**（降低打断）。
- **工具栏按钮禁用态**：无数据时测量/滤波/分析等置灰并给 tooltip“请先载入波形”（现有“工具点开后才发现没数据”）。
- **快捷键帮助**：`?` 打开 C 层小对话框；工具栏按钮 tooltip 统一格式“功能（快捷键）”。当前已有，但格式不统一（部分在 title 末尾括号，部分无）。

---

## 4. 视觉层级、配色与组件一致性

### 4.1 Token 体系（三主题共用同一套语义名）

在现有 `--bg-* / --border-* / --text-* / --accent*` 基础上补齐：

```css
/* 每个主题都定义 */
--bg-stage;            /* 画布底（现 --canvas-stage）*/
--ok / --ok-soft; --warn / --warn-soft; --danger / --danger-soft; --info / --info-soft;
--chart-1 … --chart-8; /* 与 themeManager 通道色板同源 */
--z-dock … --z-drag;
--radius-sm: 3px; --radius-md: 4px;
--control-h: 24px;     /* 紧凑密度；标准密度 28px */
--fs-label: 11px; --fs-small: 10px;
```

用 Tailwind v4 的 `@theme inline` 把 Token 映射为工具类，从此 HTML 里直接写 `bg-panel / bg-well / bg-elevated / border-subtle / text-muted / text-accent`：

```css
@theme inline {
  --color-chassis: var(--bg-chassis);  --color-panel: var(--bg-panel);
  --color-elevated: var(--bg-elevated);--color-well: var(--bg-well);
  --color-stage: var(--canvas-stage);  --color-hover: var(--bg-hover);
  --color-subtle: var(--border-subtle);--color-strong: var(--border-strong);
  --color-fg: var(--text-primary); --color-fg2: var(--text-secondary); --color-fg3: var(--text-muted);
  --color-accent: var(--accent); --color-accent-fg: var(--accent-fg); /* …ok/warn/danger */
}
```

### 4.2 清理硬编码暗色类（分三步，可脚本化）

**Step 1 — 激活态抽象（前置，先做）**：新增 `setSegActive(btn, on)` / `setBtnVariant`，用 `aria-pressed` 或 `data-active` + CSS 控制样式；替换 §0-#3 列出的 `.className =` 位置（`switchWorkspace`、`setToolBtnStyle`、`filterWorkbench.ts` L219–251、`thermalWorkbench.switchTab` L265–286、`showToast`）。

**Step 2 — 映射表 + codemod**（`scripts/migrate-tokens.mjs`，对 `index.html / main.ts / uiController.ts / excelImportModal.ts / thermalWorkbench.ts / filterWorkbench.ts` 执行）：

| 旧 | 新 |
|---|---|
| `bg-[#12161c]`, `bg-[#12161c]/95` | `bg-panel`, `bg-panel/95` |
| `bg-[#0c0f13]`, `#0e1217`, `#111821`, `#0b1016`, `#10151b` | `bg-well` |
| `bg-[#161b22]`, `#1a222d`, `#121822` | `bg-elevated` |
| `hover:bg-[#1e2530]`, `#243040`, `#1b2433` | `hover:bg-hover` |
| `bg-[#080b0f]`, `#07090e` | `bg-stage` |
| `bg-[#222933]`（分段激活） | `wvp-seg-active` |
| `border-[#222933]` 等弱边 | `border-subtle` |
| `border-[#2c3543]`, `#2c3849`, `#334155` | `border-strong` |
| `text-slate-100/200`；`300`；`400/500` | `text-fg`；`text-fg2`；`text-fg3` |
| `bg-cyan-600 text-slate-950` | `wvp-btn-primary` |
| `text-cyan-300/400` | `text-accent` |
| `bg/border/text-{emerald,amber,rose,purple,orange}-*` | `ok / warn / danger / info` 语义 Token |

按钮三级：**主** `wvp-btn-primary`（每个窗口最多 1 个）、**次** `wvp-btn`、**弱/图标** `wvp-btn-ghost`；危险 = `wvp-btn-danger`（弱底，悬停变红）。分段控件统一 `wvp-seg-track / wvp-seg-active`。

**Step 3 — 删除覆盖层**：`index.css` 中 `html.dark .bg-\[\#…\]` 与 `html:not(.dark) …!important` 整段（约 L450–L850）在截图回归通过后删除，并把 `html.dark` 分支改为 `[data-theme]` 判断（obsidian/midnight 为暗色家族，用 `color-scheme` 或 `data-tone="dark|light"` 属性，而不是依赖 `.dark` 类）。同时把 `<body class="…bg-[#0c0f13] text-slate-200">`、`<html class="…bg-[#eef2f6]…">` 改成 `bg-chassis text-fg`，并内联首屏防闪烁脚本（读取 localStorage 主题先设 `data-theme`）。

### 4.3 反馈体系

| 级别 | 载体 | 行为 |
|---|---|---|
| 瞬时信息（“Undo: …”、“游标已居中”） | **状态栏** `#statusBarContent` | 不弹出，2.5s 后淡出 |
| 成功/警告 | Toast（底部居中，**可堆叠 ≤3**） | 成功 2.5s、警告 4s，可带“撤销/查看”动作 |
| 错误 | Toast 红色，**不自动消失**，有 ✕ 与“复制详情” | — |
| 持续状态 | Badge（如 LTspice“● 实时”、模式徽章） | 统一 `.wvp-badge[data-tone]` |

- `showToast(msg, level)` 签名**保持兼容**，新增可选第三参 `{ action?: {label, onClick}, sticky?: boolean }`；`onNotify` 回调（main/thermal/FOC 共用）无需改。
- 文案规范：全中文、动宾结构、带对象（“已将通道 CH2 的 Δt 归零”），英文提示（如 `'Nothing to undo.'`、`'Load a capture tab first.'`）统一替换。
- 滤波工作台目前几乎静默（仅 1 次 Toast）：应用/预览/失败都补一条；热仿真 113 次调用中的“进度类信息”改走状态栏，避免刷屏。

### 4.4 密度与字号

热仿真 HTML 中 `text-[10px]` ×175、滤波 ×31；基线策略：**正文/标签 ≥11px，10px 仅用于单位与徽章，9px 禁用**；新增 `html[data-density="compact|comfortable"]`，控件高度与字号走变量，1080p 以上默认“标准”，1366 默认“紧凑”。

---

## 5. FOC 测功台与示波器的对齐

已有的好基础：`dyno-*` 类已经映射到同一套 `--bg-*/--accent` 变量，主题切换能联动。要补的是**一致性**与**交互缺陷**：

### 5.1 视觉对齐
1. **修复悬停失效**：`hover:dyno-text-primary` / `hover:dyno-accent-text`（9 处，如 `FocDynoLabApp.tsx` L247/L257、`SidebarParams.tsx` L21）在 Tailwind v4 下不会生成样式 → 改为在 CSS 里写 `.dyno-tab:hover{…}`，或把这些类用 `@utility` 注册。
2. **统一按钮与分段控件**：FOC 的 `dyno-btn-primary/ghost/seg-active` 与主界面的 `wvp-btn*` 合并为同一组 Token 类（`dyno-*` 作别名保留一版）。
3. **状态色**：`dyno-alert-*` 按 `html.dark` 分支且 `dyno-alert-ok` 只有文字色，调用处硬补 `border-emerald-500/40` → 改用 `--ok/--warn/--danger(-soft)` 三元组，删除 TSX 内 `text-amber-400 ×10 / border-emerald-500 ×6 / text-rose-400 ×3 / accent-cyan-500` 等硬编码（改 `accent-[var(--accent)]`）。
4. **图表配色**：新建 `chartTheme.ts` 读取 `--chart-1..8`（与示波器画布通道色板 `themeManager.getRawPaletteColor` 同源），替换 `Charts.tsx`（9 处）、Tab2（8）、Tab4（5）、Tab3（3）中的十六进制；`Tab4` 内联 SVG 也走同一函数；热力图 viridis 保留（科学配色），但悬停描边/散点色改读变量，保证 daylight 下可读。
5. **顶栏上下文**：切到 FOC 时隐藏示波器专属项（§1.1）；FOC 自身 ribbon 的“Python 源码包”从“看起来像第 5 个 Tab”改为右侧图标按钮 + 菜单（`FocDynoLabApp.tsx` L254–260）。

### 5.2 交互对齐
1. **标签页状态不丢失**：Tab 目前条件渲染（L349–468），切换即卸载，Tab4 的 Ld/Lq/J/B/Vbus/Imax/场景全部重置。改为：四个 Tab 常驻挂载仅 `hidden`（最小改动），或把参数提升到 `useFocUiState` + `sessionStorage`。
2. **侧栏**：当前折叠即卸载、无图标栏，且 `lg:overflow-y-auto` 因无高度上限而失效；<lg 时侧栏整块堆在内容上方。改为：`lg:sticky lg:top-[ribbon高] lg:h-[calc(100vh-…)] overflow-y-auto`；折叠为 48px 图标栏（保持挂载，保留分组展开状态）；<lg 变为左侧覆盖抽屉。
3. **参数重复与静默覆盖**：
   - Tab3 的 `I_idle/η_inv` 与侧栏同名参数范围不同（η：0.3–0.999 vs 0.001–1）；Tab4 的 Ld/Lq/线圈温度只在挂载时从侧栏播种；标定会**静默回写**侧栏（`FocDynoLabApp.tsx` L164–188）。方案：重复参数在副位置显示为“**同步自侧栏**”只读 + “在侧栏编辑”链接；回写后在侧栏对应字段显示“来自标定”徽章 + “撤销回填”。（是否改为只读属于交互变更，**范围/来源语义请你确认**）
4. **输入控件统一**：`SmoothNumberInput` 增加 `unit` 插槽、被限幅时短暂高亮并提示“已限制到 0.3–0.999”（现为静默）、焦点环用 `--accent`（现 `focus:outline-none` 无环）；新建 `<Field label unit hint error>`，侧栏与各 Tab 使用同一高度（`--control-h`）与对齐方式；隐藏数字微调箭头。
5. **反馈**：标定/推算等耗时计算加“计算中…”禁用态（现为 `useMemo` 同步，无反馈）；Demo 入口去重（现为顶栏 + 侧栏 3 个 + Tab3 预设），保留顶栏一个“载入 Demo”，其余合并为侧栏“预设▾”。
6. **跨工作区跳转**：“发送到示波器/热仿真”会直接切走整个工作区；加 Toast 动作“返回 FOC”，并在 header 的工作区按钮上显示小圆点提示新内容。
7. **弹窗**：Python 源码包弹窗改用统一 Dialog（Esc/点击遮罩/焦点陷阱）。

---

## 6. 分阶段落地清单

### P0 — 高收益低风险（约 2–3 天，几乎不改结构）
| 项 | 文件 |
|---|---|
| 去掉根 `select-none`，读数区 `select-text` | `index.html` L2、读数元素 |
| Esc 统一，移除“无工具时 Esc=fitView” | `uiController.ts` L2148–2221、`draggableModals.ts` L229–241 |
| Toast 升级（队列/堆叠、时长分级、sticky、动作按钮；兼容原签名）+ 全中文文案；“清空标注/测量”加撤销 Toast | `uiController.ts` L347–367、`index.html` `#scopeToast`、`main.ts`、`thermalWorkbench.ts` |
| z-index Token；`role=dialog/aria-modal`；统一 p-4 与边框色 | `index.css`、`index.html`（19 个 modal 外层） |
| 工具栏按钮无数据时禁用+提示；tooltip 格式统一 | `uiController.ts`、`index.html` |
| 修复 FOC 悬停失效；`accent-cyan-500` → `accent-[var(--accent)]`；alert-ok 加底/边 | `index.css` L851–979、`FocDynoLabApp.tsx`、`SidebarParams.tsx`、`Tab2/3` |
| FOC 四个 Tab 常驻挂载（保持状态） | `FocDynoLabApp.tsx` L349–468 |
| 抽屉/浮窗位置与宽度持久化（localStorage） | `toolDrawer.ts`、`draggableModals.ts` |
| 新增 §4.1 Token 与 `@theme inline`（只加不删） | `index.css` |

### P1 — 体验重塑（约 1.5–2 周）
| 项 | 文件 |
|---|---|
| **激活态抽象**（`setSegActive`），替换所有 `.className =` 整串改写 | `main.ts`、`uiController.ts`、`filterWorkbench.ts`、`thermalWorkbench.ts` |
| Token codemod（§4.2 Step 2）+ 三主题×三分辨率截图回归 | `scripts/migrate-tokens.mjs`、所有含硬编码类的文件 |
| 顶栏重排 + 工作区上下文显示 + 命令面板 | `index.html` L36–125、`main.ts: switchWorkspace`、新增 `commandPalette.ts` |
| 工具栏 2 行→1 行（“显示▾”“适配▾”“标注▾”） | `index.html` L131–261、`uiController.ts`（`setToolBtnStyle`/渲染模式按钮绑定） |
| 右侧单一 Dock（方案 A）或收成图标栏（方案 B） | `index.html` L309–527、`toolDrawer.ts`、`uiController.ts` 侧栏渲染 |
| 软键条：双击快捷面板 + 右键菜单 + 新快捷键 `[ ] V C` | `uiController.ts` L4714+、`index.html` |
| 画布右键菜单（位移阈值区分框选） | `uiController.ts` L2083、`handleMouseDown/Up` |
| 导入向导统一外壳 + 记住设置 + 统一术语/预设 | 新增 `importWizardShell.ts`；`excelImportModal.ts`；`index.html` L552–762；`uiController.ts` ~L3533–3665；`main.ts` L773 |
| ModalManager（栈/焦点陷阱/统一关闭） | 新增 `modalManager.ts`；`draggableModals.ts`；`toolDrawer.ts` |
| FOC：侧栏 sticky+图标栏、`Field`/`SmoothNumberInput` 改造、`chartTheme.ts`、重复参数“同步自侧栏” | `src/components/focDyno/*` |

### P2 — 细节打磨（约 1 周，可穿插）
| 项 | 文件 |
|---|---|
| Alt+拖拽平移通道 Δt（含吸附/撤销） | `uiController.ts` |
| 游标→“测量此区间”、测量卡片悬停高亮/拖序、范围色带 | `uiController.ts`、`canvasRenderer.ts`（仅叠加层） |
| 热仿真/滤波/批量工作台：最大化、子标签 `tablist` + 方向键、字号下限、密度模式 | `thermalWorkbench.ts`、`filterWorkbench.ts`、`index.html` L1771–2885 / L2888–3193 |
| 指针事件改造（抽屉缩放/弹窗拖拽） | `toolDrawer.ts`、`draggableModals.ts` |
| 首屏防闪烁主题脚本；Google Fonts 改本地自托管（离线/内网仪器场景） | `index.html` `<head>`、`vite` 资源 |
| 空状态引导（首次使用提示、示例文件入口） | `index.html` `#emptyScopeOverlay` |
| 无障碍：图标按钮 `aria-label`、软键 `role=button`+键盘操作 | `index.html`、`uiController.ts` |

---

## 7. DOM ID 保护与迁移策略

- `index.html` 共 **801** 个 id；TS 里 `getElementById('字面量')` 引用 **670** 个去重 id。核对结果：仅 3 个被引用但静态 HTML 中不存在（`bldcPwmJumpWorstBtn`、`openFilterMenuBtn`、`stripAddMeasBtn`，应为动态创建或遗留可选引用，改版时顺手确认），其余全部存在。
- **规则**：
  1. 只移动/重新包裹元素，**不删除、不改名** 任何 id；需要“合并重复入口”时保留原 id 的元素（可 `hidden`）并转发 `click`。
  2. 新增容器一律使用 `data-*` 钩子，不新占用旧 id 命名空间。
  3. 在 CI 加一条脚本：从原 `index.html` 抽出 id 集合（基线），改版后断言“基线 ⊆ 新集合”；再扫描所有 `getElementById('…')` 字面量须全部命中。
- **必须保持稳定的 id 前缀/清单**：`ws*`、`tabsContainer`、`loadBtn`、`fileInput`、`*Ltspice*`、`themeSelect`、`open*Btn`、`export*Btn`、`togglePanelBtn`、`timebase*`、`pan*`、`acq*`、`*ModeBtn`、`overlap/separateViewBtn`、`renderMode*`、`decim*`、`measure*/strip*`、`channelSoftkeysBar`、`measurementStripBar`、`toolDrawer*`、`active*`、`vDiv*`、`vOffset*`、`chTimeShift*`、`curMode*`、`cursor*`、`fft*`、`xy*`、`scopeToast`、`statusBarContent`、`hoverInfoReadout`、`focDynoLabView`、`csv*`、`xls*`、以及全部 `*Modal` 根节点。
- 类名约定：`.tool-dockable / .tool-wide-modal / .modal-overlay / .wvp-dropdown* / .cur-mode-btn / .sk-vis-btn` 被 JS 直接查询，**改名需同步改 JS**。

---

## 8. 验收与回归

1. **视觉回归**：Playwright 截图矩阵 = 3 主题 × 3 视口（1366×768、1600×900、1920×1080）× 关键状态（空态、有数据、抽屉开、Split、FFT、XY、导入向导 ×2、热仿真、FOC 4 个 Tab），P1 的 codemod 前后对比。
2. **ID 与绑定断言**：§7 的脚本放入 CI。
3. **动线计数**（目标）：
   | 任务 | 现状 | 目标 |
   |---|---|---|
   | 改某通道 V/div（抽屉开、<1520） | ≥3 步（关抽屉/展开面板→选通道→调） | 1–2 步（软键双击→调） |
   | 对游标区间做测量 | ≥4 步 | 1 步 |
   | 导入已用过格式的 CSV | 4 步（拖入→改单位→选采样率→加载） | 2 步（拖入→Enter） |
   | 清空测量后反悔 | 不可恢复 | Toast 撤销 |
   | FOC 切 Tab 再回 | 状态丢失 | 保持 |
4. **可访问性**：所有 Dialog 通过 Tab 循环、Esc、焦点还原检查；对比度 WCAG AA（三主题的 `--text-muted` 与 `--bg-panel` 组合需抽查，obsidian `#8b9ab0` on `#141922` 偏边缘）。

---

## 9. 需要你确认的决策点

1. **右侧布局选 A（单一 Dock）还是 B（保留两套、右面板收成图标栏）？** A 收益大、改动也大。
2. **CSV 导入是否开放“表头行/首数据行”手动指定？**（牵涉解析层，若不开放则只做只读展示。）
3. **FOC 中重复参数改为“只读同步自侧栏”是否可以接受？** 以及标定回写加“撤销回填”。
4. **热仿真是否长期保持弹窗形态，还是升级为第三个工作区？**（本方案默认保持弹窗 + 最大化。）
5. 是否同意把 `Esc` 不再触发 `fitView`。
