# WAVE-Test 温度相关功率行为模型（Temp-Power ROM）开发方案

## 一、核心开发思路与工程红线

目标：在 WAVE-Test 现有示波器与 MOS 热仿真工作台基础上，新增“波形导入 → 温度相关功率行为模型提取 → 导出 LTspice 实时电热闭环 `.lib` / `.asy` / `.cir`”能力。导出的 `.subckt` 接入用户的 LTspice 热阻网络后，由热网络提供实时结温 `V(Tj)`（1V = 1°C），本模型输出随 `V(Tj)` 动态变化的功率热流 `I(Tj)`（1A = 1W），形成高速双向电热闭环。

执行期间必须遵守的 6 条硬约束：
1. **复用现有数据链，不重写解析器与画布**：直接消费示波器已加载的内存波形通道、`cursorEngine.ts` 游标区间、全局映射栏 `#thermGlobalMapBar` 以及 `ltspiceParser.ts` 解析结果。
2. **严格遵守工程诚实性规范**：区分实测/多温扫参拟合与单温+手册系数估算，禁止静默编造缺失维度（例如缺少对管交叉温度点时，禁止虚构 $Q_{rr}(T_{j,\text{fw}})$ 斜率，必须显式降级并在 UI 与 `.lib` 注释中标注 provenance）。
3. **双轨导出形态，覆盖两类工况**：
   - **模式 A（工况包络 × 实时 Tj 反馈，挂在 Tab 2 `#thermalPanelLoss`）**：直接读取单温/多温复杂工况波形（如堵转、SVPWM/DPWM1 周期），生成 PWL 基线包络 × 温度倍率函数，仅暴露 `Tj` 或 `Tj_H, Tj_L` 引脚，零电气激励接线。
   - **模式 B（通用电热 ROM 功率源，挂在 Tab 5 `#thermalPanelDpt`）**：消费 `dptAnalyzer.ts` 的多电流×多温度双脉冲与静态提取结果，生成平滑解析式 `HB_LOSS_ROM`（引脚：`I_ph, Duty, Fsw, Vbus, Tj_H, Tj_L`）。
4. **LTspice 求解器收敛红线（不可违反）**：
   - 禁止生成二维/三维 `table()`（LTspice 原生仅支持一维 `table()`）。
   - 所有读取 `V(Tj)` 的表达式必须强制钳位 `limit(V(Tj), -55, 200)`，防止 `.op` 求解发散。
   - 模式 B 相电流过零换象限必须使用 `0.5*(1 + tanh(I_ph / I_eps))` 保持一阶导数连续。
   - 热流极性必须与 Tab 1 `MOS_THERM`（`thermalEngine.ts` / `thermalNetwork.ts`）完全对齐：正功率流方向为 `B_Heat 0 Tj I=max(0, V(P_tot))`（正电流注入 `Tj` 节点使其升温）。
5. **纯逻辑与 DOM 严格解耦**：所有波形切分、抽稀、拟合、体检与网表文本生成均位于无 DOM 依赖的纯 TypeScript 模块中，保证无头单测覆盖。
6. **兼容离线单文件构建**：不新增重型第三方 npm 依赖，确保 `npm run build` 及 `scripts/generate-single-html.js` 单文件打包流程全部通过。

## 二、模块架构与文件改动清单

| 文件路径 | 变更类型 | 职责定义 |
|---|---|---|
| `src/modules/focThermal/tempPowerRomTypes.ts` | 新增 | 输入数据结构（`TempStepWaveform`）、拟合结果、物理体检报告、导出产物（`.lib` / `.asy` / `.cir`）接口 |
| `src/modules/focThermal/tempPowerRomEngine.ts` | 新增 | 纯净硅片功率直通 / `Vds*Ids` 剥离切分、PWM 周期平均、能量守恒 RDP 抽稀、多温度最小二乘拟合、物理合理性校验、模式 B 提取与 `Rds(on)-Tj` 曲线转换 |
| `src/modules/focThermal/tempPowerSpiceExporter.ts` | 新增 | 生成收敛加固版 `.lib`（模式 A 单管/半桥 + 模式 B 半桥）、引脚严格对齐的 `.asy` 符号文本、恒温扫参自检 `.cir`、网表静态检查器 |
| `src/modules/focThermal/tempPowerRomDom.ts` | 新增 | Tab 2（模式 A）与 Tab 5（模式 B）UI 控制器与事件桥接，保持 `thermalWorkbench.ts` 精简可维护 |
| `src/modules/focThermal/tempPowerRom.test.ts` | 新增 | 单元测试：合成多温度波形反演精度、PWL 抽稀能量守恒、模式 A/B 网表静态检查、极性/降级边界测试 |
| `src/types/models.ts` & `src/parsers/ltspiceParser.ts` | 小改 | 无破坏保留 `.raw` / `.txt` 每个 `.step` 的参数键值对（`stepParams?: Record<string, number>`） |
| `src/modules/thermalWorkbench.ts` & `index.html` | 增量接入 | Tab 2 新增功率源切换与模式 A 导出卡片；Tab 5 挂载模式 B 导出与 `Rds(on)-Tj` 一键同步到 Tab 4 |
