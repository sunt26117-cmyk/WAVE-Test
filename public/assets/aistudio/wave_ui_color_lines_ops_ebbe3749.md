# WAVE-Test 界面优化：配色 · 线条 · 操作逻辑

基于新包 `WAVE-Test-UI-Pack.zip`。这一版已经做了不少改进（命令面板、右键菜单、Esc 优先级链、撤销 Toast、`bg-panel/text-fg/border-line` 语义类、`wvp-btn*` 体系等），所以这次不重复上一轮的结构建议，只处理你点名的三件事。

方法：用 Tailwind 编译 `index.html` + `index.css`，在 Chrome 里渲染 3 个主题，再做 WCAG 对比度审计。**下面的"After"是真实渲染结果**，不是示意图。

---

## 1. 诊断（带数据）

### 1.1 线条：该有的看不清，不该有的太多
| 问题 | 数据 |
|---|---|
| **控件边框对比度不达标** | 输入框/下拉边框对背景仅 **1.3 : 1**（daylight）、1.36（obsidian）、1.47（midnight）；WCAG 1.4.11 要求 ≥ 3 : 1。浅色主题白底输入框几乎"融"进面板 |
| **每个按钮都带框** | `index.html` 里 `border border` 608 处；工具栏 ~25 个按钮各自一圈边框，视觉上是"一排小方块" |
| **多层嵌套线** | 右侧面板：卡片边 → 内部按钮边 → 步进器边 → 分段控件边（最多 4 层）。测量抽屉：分组盒子边框 + 标题下划线 + 内部输入边框（3 层） |
| **弹窗双轮廓** | `.modal-overlay > div` 同时有 `border` 和 `--shadow-modal` 里的 1px ring（`0 0 0 1px …`），深色下是两圈亮线 |
| **圆角混用** | `rounded-sm` 427 / `rounded-xs` 340 / `rounded` 64，实际是 2px 与 4px 混用，嵌套时圆角不同心 |
| **线条色仍有硬编码** | `border-[#222933]` 270 处、`#2c3543` 22、`#1f2732` 22、`#1b222c` 14，靠 `index.css` 里 124 条 `!important` 覆盖 |

### 1.2 配色：对比度不足 + 强调色泛滥
daylight 的 `--accent: #0284c7` 作文字只有 **3.9 : 1**，白字压在它上面（主按钮）只有 **4.1 : 1**，均不达 AA；`--text-muted` 在 `bg-well` 上 **4.2 : 1**。深色两个主题的文字对比度没问题，问题在线条（见上）。

强调色泛滥（来自截图）：
- 同一屏有 3 处实心强调色：工作区切换"示波器"、模式"时域"、顶栏"打开文件"；"MOS 热仿真"又是带边框的浅强调底，**看起来像"已选中"状态，其实只是个启动按钮**。
- 弹窗里"主操作"按钮五种颜色：数学通道应用=紫、功率应用=绿、电机应用=橙、异常扫描=琥珀、批量/添加指标=绿。用户学不会"哪个颜色代表确认"。
- 弹窗标题和分组标题彩虹色：青 / 琥珀 / 紫 / 绿混用，没有语义。
- 现存硬编码：`index.html` 中 `bg-[#…]` 248、`text-slate-*` 227、`cyan-*` 202；`main.ts` 73/96/33；`uiController.ts` 21/22/4；`thermalWorkbench.ts` 12/25/11。

### 1.3 操作逻辑（这一版剩下的问题）
| # | 问题 | 位置 |
|---|---|---|
| a | **下拉框拿到焦点后全部快捷键失效**：`isTypingInInput` 把 `SELECT` 也算进去，用户在 V/div、通道下拉里选完值，焦点还留在 select 上，此时按 `F/A/1-8/方向键` 没反应，甚至方向键会改下拉值 | `uiController.ts` L3087–3090、L3145 |
| b | `?` 快捷键帮助、CSV 弹窗 Esc 仍直接 `style.display` 开关，绕过 `modalManager` 和各弹窗自己的关闭逻辑 | L3129–3134、L3148–3151 |
| c | 快捷键重复且语义分散：`Shift+1-8` 与 `H` 都是"显示/隐藏通道"；`T`/`C` 都在切游标；没有 `Delete` 删除选中标注（只能右键菜单 `ctxDeleteAnnotationBtn`） | L3157–3203、L2838 |
| d | **Toast 仍是单实例**：新消息覆盖旧消息，只有 `{undoable}` 一个选项，错误 3.4 s 就消失；约 **181** 次调用里有 ~37 条以英文开头（如 `Zeroed vertical offset`、`Nothing to undo.`） | `uiController.ts` L470–509 |
| e | 画布左缘 Y 轴拖拽偏移、`Alt+拖` 调 Δt、右键单击菜单都做好了，但**只在底部状态栏写小字提示**，首次使用不可发现 | `index.html` footer |
| f | `html` 根节点仍是 `select-none`，读数、测量卡片无法选中复制 | `index.html` L2 |

---

## 2. 已落地并验证的 CSS 补丁（零 DOM / ID / JS 改动）

交付物：

- 完整可替换的 [`index.css`](file:///home/antigravity/wave-test-polished/src/index.css)（原文件 + 末尾追加补丁）
- 单独补丁块 [`ui-polish-v2.css`](file:///home/antigravity/wave-test-polished/ui-polish-v2.css)（约 230 行，可直接追加到原 `index.css` **末尾**，必须放最后，才能压过旧的映射规则）
- 工具：[`contrast-audit.mjs`](file:///home/antigravity/wave-test-polished/tools/contrast-audit.mjs)（审计现状）、[`contrast-proposal.mjs`](file:///home/antigravity/wave-test-polished/tools/contrast-proposal.mjs)（校验新色值）、[`screenshot-themes.mjs`](file:///home/antigravity/wave-test-polished/tools/screenshot-themes.mjs)（三主题截图回归）

### 2.1 线条体系：3 级线 + 1 个状态
| Token | 用途 | 目标对比 |
|---|---|---|
| `--border-subtle` | 分隔线、卡片发丝线 | 1.4–1.7 : 1 |
| `--border-strong` | 容器 / 弹窗外沿 | 1.7–2.9 : 1 |
| **`--border-control`（新增）** | **input / select / textarea 边框** | **≥ 3 : 1** |
| `--accent` + `--focus-ring` | 聚焦 / 激活 | — |

规则（均已写进补丁）：
1. **控件边框统一用 `--border-control`**，悬停加深、聚焦变 accent + 2px ring。
2. **复合控件（步进器 `− 值 +`）只让外壳有边**，内部 select/input 边框透明，聚焦用 `:focus-within`。
3. **工具栏按钮扁平化**（`.wvp-tb-btn`）：默认无底无框，悬停才出底色，按下态用 accent-soft。约 25 个方框消失，仍保留分组按钮（撤销/重做、标注工具）的外框来表示"一组"。
4. **弹窗内的灰盒分组去第二层线**：保留底色填充，边框变透明（仍占 1px，布局不抖），分组标题下划线隐藏。
5. **弹窗只留一圈外沿**：去掉 `--shadow-modal` 里的 1px ring。
6. **圆角刻度**：控件 4px、分段内按钮 3px、卡片 6px、弹窗 8px（通过覆盖 Tailwind 的 `--radius-xs/sm`，所有现有 `rounded-xs/sm` 自动同步）。
7. 热仿真等**子页签改为下划线样式**（原为整块实心强调色胶囊）。

### 2.2 配色
| 项 | 旧 → 新 |
|---|---|
| daylight `--accent` | `#0284c7` → **`#0369a1`**（文字 3.9→**5.7**，主按钮白字 4.1→**5.9**） |
| daylight `--text-muted` | `#64748b` → `#566579`（在 well 上 4.2→**5.2**） |
| daylight 控件边 | `#d8e0ea`(1.3) → `#8190a6`(**≥3.0**) |
| obsidian 控件边 | `#39485e`(1.9) → `#5d6c82`(**3.5**)；分隔线 `#242e3d`→`#2b3748`(1.29→**1.46**) |
| midnight 控件边 | `#415780`(2.4) → `#62779c`(**4.0**)；分隔线 `#243554`→`#2c4065`(1.40→**1.66**) |

强调色收敛：
- **工作区切换**激活态：不再是实心青/蓝，改为"浮起白底 + 底部 2px accent 线"，让给下面的模式切换和主操作。
- **启动类按钮**（MOS 热仿真）：中性文字 + 仅图标着色，不再伪装成选中态。
- **所有弹窗的"主操作"按钮统一用 accent**（紫/绿/橙/琥珀实心按钮全部映射；ID 与事件不变）。
- 弹窗标题统一主文字色；彩虹分组标题统一次级文字色。
- `<kbd>`、复选/单选/滑块统一 `accent-color: var(--accent)`。

### 2.3 前后对比（真实渲染）

````carousel
**Daylight — 工具抽屉 + 右面板（Before）**
![before daylight](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/before_daylight_drawer.png)
<!-- slide -->
**Daylight（After）**：工具栏扁平、控件边清晰、灰盒不再双线、主按钮深蓝
![after daylight](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/after_daylight_drawer.png)
<!-- slide -->
**Obsidian（Before）**
![before obsidian](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/before_obsidian_drawer.png)
<!-- slide -->
**Obsidian（After）**
![after obsidian](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/after_obsidian_drawer.png)
````

````carousel
**热仿真工作台（Before）**：胶囊页签 + 控件边几乎不可见
![before thermal](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/before_obsidian_thermal.png)
<!-- slide -->
**热仿真工作台（After）**：下划线页签、下拉/输入边框可见、标题回到主文字色
![after thermal](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/after_obsidian_thermal.png)
<!-- slide -->
**CSV 导入（Before）**
![before csv](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/before_obsidian_csv.png)
<!-- slide -->
**CSV 导入（After）**
![after csv](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/after_obsidian_csv.png)
<!-- slide -->
**Midnight 主界面（After）**
![after midnight](/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/a1f38166-e68b-45ae-8fea-8b77466df83a/img/after_midnight_main.png)
````

> [!NOTE]
> 截图是静态渲染（无数据、JS 未运行，抽屉和弹窗是手动展开的），用来验证 CSS，不代表带波形的动态界面。包里缺算法模块，没法 `npm run dev`，所以我没有在真实应用里跑。

> [!WARNING]
> 补丁里有几处依赖当前 HTML 的 class 命名做选择器（如 `[class*="border-[#222933]"]`、`.flex.bg-well.border.overflow-hidden`、`button[class~="font-semibold"][class*="bg-emerald-600"]`）。这是为了**不改 HTML 就能收敛**。正式做法是第 3 节的 HTML 清理，清理后这些选择器可以逐条删除。
> 已知没覆盖到的：个别分组标题（如"自定义扩展指标"）在 daylight 下仍是绿色，因为它的 class 组合不在选择器内。

---

## 3. 还需要你合并后做的（需要改 HTML / TS，按优先级）

### 3.1 P0：把"补丁式覆盖"变成"源头一致"
1. **HTML 硬编码清理**（可脚本化，映射表见上一轮方案 §4.2）：`bg-[#12161c]→bg-panel`、`#0c0f13→bg-well`、`#161b22→bg-elevated`、`hover:bg-[#1e2530]→hover:bg-hover`、`border-[#222933]→border-line`、`#2c3543→border-line-strong`、`text-slate-200/300/400→text-fg/fg-secondary/fg-muted`。完成后删掉 `index.css` L822–L1238 里 124 条 `!important` 映射。
2. **新增语义类**让按钮"主/次/弱/危险"成为 class 而不是颜色：
   - `wvp-btn-primary`（已有）用于所有确认/执行；`wvp-btn`（次）；`wvp-tb-btn`（工具栏弱）；`wvp-btn-danger-ghost`（已有）。
   - 把 `mathApplyBtn / powerApplyBtn / motorApplyBtn / anomRunBtn / batchRunBtn / measureCustomAddBtn` 的 `bg-*-600` 换成 `wvp-btn-primary`，补丁里的 `:is([class*="bg-purple-…"])` 选择器随之删除。
3. **新增 `.wvp-field`**（input/select/textarea 的统一类）：`background: var(--bg-input); border:1px solid var(--border-control); border-radius: var(--radius-sm); height: var(--control-h)`，HTML 里逐步替换 `bg-well border border-line rounded px-2 py-1` 这类拼接串；补丁第 1 节的元素选择器随后收窄。
4. `index.html` 根 `<html class="… select-none">` 去掉 `select-none`，只在画布、按钮、工具栏上加 `select-none`；`#hoverInfoReadout`、测量卡、游标读数网格设 `select-text`。

### 3.2 P0：操作逻辑修复（`uiController.ts`）
```ts
// a) 下拉选完后立刻交还焦点，快捷键不会"死"
document.addEventListener('change', (e) => {
  const t = e.target as HTMLElement;
  if (t instanceof HTMLSelectElement) t.blur();
}, true);

// a') isTypingInInput 只把真正的文本输入算进去
const isTypingInInput = !!activeEl && (
  activeEl.tagName === 'TEXTAREA' ||
  (activeEl.tagName === 'INPUT' && !['checkbox','radio','range','button','color'].includes((activeEl as HTMLInputElement).type)) ||
  (activeEl as HTMLElement).isContentEditable
);
// SELECT：打开状态下方向键归下拉，其余字母键仍作快捷键
```
- **`?` 与 CSV 弹窗 Esc** 改走 `registerModalCloser` / `closeTopmostFloatingModal`（`modalManager.ts` 已有 API），去掉直接 `style.display`。CSV 弹窗关闭时要保留 `clearPendingCsvImport(true)`，可作为 closer 注册。
- **快捷键整理**：保留 `H`（当前通道显隐）与 `Shift+1-8`（指定通道显隐）但在帮助里合并为一条；新增 **`Delete/Backspace` 删除选中标注**（复用 `ctxDeleteAnnotationBtn` 的 handler）；游标保留 `C` 循环、`T` 开关，帮助里并成一条。
- **Toast 升级**（`showToast` 签名保持兼容，增加第 3 参字段）：
  ```ts
  options?: { undoable?: boolean; sticky?: boolean; action?: { label: string; onClick: () => void } }
  ```
  `error` 默认 `sticky`（带 ✕）；`warn` 5 s；`info/success` 2.8 s；队列最多堆叠 3 条（`#scopeToast` 改为容器，子节点复用现有 `wvp-alert-*`）。把以英文开头的约 37 条文案统一成中文，用一次 grep + 人工替换即可：
  `grep -nE "showToast\(\s*[\`'\"][A-Za-z]" src`。
- **可发现性**：首次进入有数据的标签页时，在画布角落显示一次性提示（`localStorage` 记已读）："左缘拖拽=偏移 · Alt+拖=Δt · 右键=菜单 · 右键拖=框选"。当前只有页脚小字。

### 3.3 P1
- 把 `--control-h`、`--fs-label`、`--fs-small` 做成 Token，并加 `html[data-density="compact|comfortable"]`（补丁已为 9px 文字预留规则）。
- FOC 的 `dyno-*` 与示波器的 `wvp-*` 共用 `--border-control` 和同一套按钮三级；`chartTheme.ts` 的网格/轴线色改读 `--border-subtle` / `--text-muted`。
- `thermalWorkbench.ts` 里 12 处 `bg-[#…]`、19 处 `border-[#…]`、25 处 `text-slate-*` 在动态 `innerHTML` 里，需要单独扫一遍（HTML 清理脚本覆盖不到模板字符串）。

---

## 4. 如何验收
1. 把 `src/index.css` 换成补丁版（或追加补丁块到末尾），`npm run dev`。
2. 跑 `node tools/contrast-audit.mjs`：把 `src/index.css` 里的新色值填进脚本，确认控件边 ≥ 3 : 1、accent 文字 ≥ 4.5 : 1。
3. 三主题 × 三视口（1366 / 1600 / 1920）截图对比，重点看：工具栏、右面板、测量抽屉、导入弹窗、热仿真各页签、FOC 四个页签（FOC 本次没有渲染，补丁对它的 `dyno-*` 输入框同样生效，因为用的是元素选择器）。
4. 手动回归：选完下拉后按 `F`/方向键；`?` 与 `Esc` 逐级关闭；右键菜单；Alt+拖。

## 5. 需要你确认
1. **工具栏扁平化**会让按钮"不像按钮"（靠悬停才出现底色）。如果你的用户偏好明显可点击，我可以改成"保留 1 层浅底、不要边框"。
2. **所有主操作统一成 accent** 后，"危险/不可逆"操作（如清空）需要靠 `wvp-btn-danger-ghost` 区分，是否同意？
3. 是否要我继续做 §3.1 的 HTML 脚本化清理（codemod）和 §3.2 的 TS 改动？没有算法模块我无法跑完整 `tsc`，只能做到语法与单文件检查，需要你合并后跑 `npm run lint && npm test`。
