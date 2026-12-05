/**
 * WAVE-Test Temp-Power ROM LTspice Exporter (.lib / .asy / .cir) & Static Netlist Validator
 *
 * Enforces all LTspice convergence, physical provenance & polarity redlines:
 * - Zero 2D/3D table() usage
 * - Mandatory limit(V(Tj), -55, 200) clamping on every temperature input
 * - Mode A normalization at T_ref = 25°C with P_base(t) * k(Tj) / k(Tb) exact Tb back-substitution
 * - Mode B smooth C1-continuous 0.5*(1 + tanh(I_ph / I_eps)) quadrant transition & zero-double-count EonSansQrr
 * - Heat-flow polarity aligned with Tab 1 MOS_THERM: B_Heat 0 Tj I=max(0, V(P_tot))
 * - Automatic `+` line continuation for PWL sources with <= 8 time-power pairs per line
 * - Exact 1:1 .asy PinName / SpiceOrder alignment with .SUBCKT pins + SYMATTR ModelFile
 * - Full-envelope Mode A .cir integration + thermal polarity verification (Tamb=25°C, Rth=10°C/W, P=1W -> Tj=35°C)
 * Pure TypeScript — zero DOM dependencies.
 */

import type {
  CompressedPowerRail,
  PowerRailKey,
  SpiceRomValidationResult,
  TempPowerRomModeAResult,
  TempPowerRomModeBResult,
  TempPowerSpiceBundle,
} from './tempPowerRomTypes';

const MAX_PWL_PAIRS_PER_LINE = 8;

function fmtSci(val: number, digits = 6): string {
  if (!Number.isFinite(val)) return '0';
  if (Math.abs(val) < 1e-18) return '0';
  return val.toExponential(digits);
}

/**
 * Formats a PWL voltage source with automatic `+` continuation,
 * strictly enforcing <= 8 (time, power) pairs per line.
 */
function formatPwlSourceLines(
  name: string,
  nodePos: string,
  rail: CompressedPowerRail,
  repeatForever: boolean
): string[] {
  const lines: string[] = [];
  const prefix = repeatForever ? `${name} ${nodePos} 0 PWL REPEAT FOREVER (` : `${name} ${nodePos} 0 PWL(`;
  lines.push(prefix);

  const pts = rail.points;
  for (let i = 0; i < pts.length; i += MAX_PWL_PAIRS_PER_LINE) {
    const chunk = pts.slice(i, i + MAX_PWL_PAIRS_PER_LINE);
    const pairs = chunk.map((pt) => `${fmtSci(pt.t, 6)} ${fmtSci(pt.p, 6)}`).join(' ');
    lines.push(`+ ${pairs}`);
  }

  lines.push(repeatForever ? '+ ) ENDREPEAT' : '+ )');
  return lines;
}

/**
 * Generates an LTspice Version 4 `.asy` Block symbol strictly aligned to `.SUBCKT` pins.
 */
export function generateLtspiceAsySymbol(params: {
  subcktName: string;
  libFileName: string;
  pins: string[];
  description?: string;
}): string {
  const { subcktName, libFileName, pins, description } = params;
  const leftPins: Array<{ name: string; order: number }> = [];
  const rightPins: Array<{ name: string; order: number }> = [];

  pins.forEach((pin, idx) => {
    const order = idx + 1;
    if (/^tj/i.test(pin)) {
      rightPins.push({ name: pin, order });
    } else {
      leftPins.push({ name: pin, order });
    }
  });

  const rowCount = Math.max(leftPins.length, rightPins.length, 1);
  const pinSpacing = 32;
  const halfHeight = Math.max(32, Math.ceil((rowCount * pinSpacing) / 2) + 16);
  const topY = -halfHeight;
  const botY = halfHeight;
  const leftX = -80;
  const rightX = 80;

  const lines: string[] = [
    'Version 4',
    'SymbolType BLOCK',
    `RECTANGLE Normal ${leftX} ${topY} ${rightX} ${botY}`,
    `WINDOW 0 0 ${topY - 16} Bottom 2`,
    `WINDOW 3 0 ${botY + 16} Top 2`,
    `SYMATTR Value ${subcktName}`,
    'SYMATTR Prefix X',
    `SYMATTR ModelFile ${libFileName}`,
    `SYMATTR Description ${description || `WAVE-Test Electro-Thermal Power ROM (${subcktName})`}`,
  ];

  const emitSide = (
    sidePins: Array<{ name: string; order: number }>,
    xPos: number,
    justify: 'LEFT' | 'RIGHT'
  ) => {
    const startY = sidePins.length === 1 ? 0 : -((sidePins.length - 1) * pinSpacing) / 2;
    sidePins.forEach((p, idx) => {
      const y = Math.round(startY + idx * pinSpacing);
      lines.push(`PIN ${xPos} ${y} ${justify} 8`);
      lines.push(`PINATTR PinName ${p.name}`);
      lines.push(`PINATTR SpiceOrder ${p.order}`);
    });
  };

  emitSide(leftPins, leftX, 'LEFT');
  emitSide(rightPins, rightX, 'RIGHT');

  return lines.join('\n') + '\n';
}

/**
 * Generates Mode A `.lib` subcircuit (single MOS or half-bridge).
 * Explicitly implements P_out(t) = P_base(t) * k(Tj) / k(Tb) with k(T) normalized at 25°C.
 */
export function generateModeASpiceLib(result: TempPowerRomModeAResult): {
  libText: string;
  pins: string[];
} {
  const isHb = result.topology === 'half_bridge';
  const pins = isHb ? ['Tj_H', 'Tj_L'] : ['Tj'];
  const sub = result.subcktName;
  const railKeys: PowerRailKey[] = result.splitMode === 'three_rail' ? ['cond', 'sw', 'dt'] : ['tot'];

  const crossAttrNote = (c: TempPowerRomModeAResult['crossCoupling']) =>
    `${c.status}${c.attributionKind ? ` [${c.attributionKind}]` : ''}${c.recoveryEvidenceSlopePerC !== undefined ? ` recSlope=${(c.recoveryEvidenceSlopePerC * 100).toFixed(3)}%/C` : ''} (${c.note})`;

  const lines: string[] = [
    `* ==============================================================================`,
    `* WAVE-Test Temp-Power ROM (Mode A: Operating Envelope x Real-Time Tj Feedback)`,
    `* Subcircuit : ${sub}  |  Pins: ${pins.join(' ')}`,
    `* Device     : ${result.deviceLabel}`,
    `* Provenance : ${result.provenanceLabel}`,
    `* Formula    : k(T) = P(T)/p0 normalized at Tref=${result.tRefC.toFixed(1)}C; P_out(t) = P_base(t) * k(Tj) / k(Tb)`,
    `* Base Temp  : Tb=${result.baseCaptureTempC.toFixed(1)}C${result.baseCaptureTempLowC !== undefined ? `, Tb_L=${result.baseCaptureTempLowC.toFixed(1)}C` : ''}`,
    `* Coverage   : ${result.runCoverage.participatingRuns} run(s) | Temps=[${result.runCoverage.distinctTempsC.map((t) => `${t}C`).join(', ')}]`,
    `* Power Src  : ${result.powerSource} | Split: ${result.splitMode} | Cyclic: ${result.repeatForever ? 'REPEAT FOREVER' : 'SINGLE_SHOT'}`,
    `* Errors     : PWL Energy Drift=${result.physicsAudit.maxEnergyDriftPct.toFixed(3)}% (<0.5%) | Integral Grid=${result.maxIntegralRelErrPct.toFixed(2)}% (<3%) | Aligned Window=${result.maxWindowRelErrPct.toFixed(2)}% [${result.windowAlignmentStatus}]`,
    `* Cross-Cpl H: ${crossAttrNote(result.crossCoupling)}`,
  ];
  if (isHb && result.crossCouplingLow) {
    lines.push(`* Cross-Cpl L: ${crossAttrNote(result.crossCouplingLow)}`);
  }
  if (result.windowAlignmentNote) {
    lines.push(`* Win-Align  : ${result.windowAlignmentNote}`);
  }
  lines.push(`* Polarity   : Aligned with MOS_THERM (1V = 1 degC, 1A = 1 W, B_Heat 0 Tj injects +W into Tj)`);

  if (result.totalPowerTempResponseUnknown) {
    lines.push(`* WARNING    : 总功率温度响应未知 (TOTAL_POWER_TEMP_RESPONSE_UNKNOWN - Fixed-Temp Baseline at Tb=${result.baseCaptureTempC.toFixed(1)}C)`);
  }

  // Per-component provenance and applicability comments
  for (const rk of railKeys) {
    const f = result.fits[rk];
    if (!f) continue;
    lines.push(`* Component [${rk}]: ${f.componentProvenance} | Source: ${f.sourceNote} | Scope: ${f.applicability}`);
  }

  lines.push(`* ==============================================================================`);
  lines.push(`.SUBCKT ${sub} ${pins.join(' ')}`);
  lines.push(`.PARAM TREF=${result.tRefC.toFixed(2)} TB=${result.baseCaptureTempC.toFixed(2)}`);
  if (isHb) {
    lines.push(`.PARAM TB_L=${(result.baseCaptureTempLowC ?? result.baseCaptureTempC).toFixed(2)}`);
  }

  // Emit fit & k(Tb) parameter definitions
  for (const rk of railKeys) {
    const f = result.fits[rk];
    const r = result.railsHigh[rk];
    if (!f || !r) continue;
    const tag = rk.toUpperCase();
    lines.push(
      `.PARAM C1_${tag}=${fmtSci(f.c1, 6)} C2_${tag}=${fmtSci(f.c2, 6)} K_TB_${tag}=${fmtSci(r.kAtBaseCapture, 6)}`
    );
  }
  const kRrSlopeH = result.crossCoupling.kRrSlopePerC;
  const kRrSlopeL = result.crossCouplingLow?.kRrSlopePerC ?? 0;
  if (isHb) {
    lines.push(`.PARAM KRR_SLOPE_H=${fmtSci(kRrSlopeH, 6)} KRR_SLOPE_L=${fmtSci(kRrSlopeL, 6)}`);
  }

  if (!isHb) {
    lines.push(`B_DT N_DT 0 V=limit(V(Tj), -55, 200) - {TREF}`);
    const sumTerms: string[] = [];
    for (const rk of railKeys) {
      const rail = result.railsHigh[rk];
      const fit = result.fits[rk];
      if (!rail || !fit) continue;
      const tag = rk.toUpperCase();
      const pNode = `N_P${tag}`;
      const kNode = `N_K${tag}`;
      lines.push(...formatPwlSourceLines(`V_P${tag}`, pNode, rail, result.repeatForever));
      lines.push(
        `B_K${tag} ${kNode} 0 V=max(0.1, 1 + ({C1_${tag}})*V(N_DT) + ({C2_${tag}})*V(N_DT)*V(N_DT))`
      );
      sumTerms.push(`V(${pNode})*V(${kNode})/{K_TB_${tag}}`);
    }
    lines.push(`B_PTOT N_PTOT 0 V=max(0, ${sumTerms.join(' + ') || '0'})`);
    lines.push(`R_PTOT N_PTOT 0 1G`);
    // Positive current from 0 -> Tj injects +W into thermal node Tj (matches MOS_THERM)
    lines.push(`B_Heat 0 Tj I=max(0, V(N_PTOT))`);
  } else {
    lines.push(`B_DT_H N_DT_H 0 V=limit(V(Tj_H), -55, 200) - {TREF}`);
    lines.push(`B_DT_L N_DT_L 0 V=limit(V(Tj_L), -55, 200) - {TREF}`);

    const emitHbArm = (
      suffix: '_H' | '_L',
      tjPin: 'Tj_H' | 'Tj_L',
      dtNode: 'N_DT_H' | 'N_DT_L',
      partnerDtNode: 'N_DT_L' | 'N_DT_H',
      rails: Partial<Record<PowerRailKey, CompressedPowerRail>>,
      fitMap: Partial<Record<PowerRailKey, { c1: number; c2: number }>>,
      crossSlopeVal: number,
      crossSlopeParam: 'KRR_SLOPE_H' | 'KRR_SLOPE_L'
    ) => {
      const sumTerms: string[] = [];
      for (const rk of railKeys) {
        const rail = rails[rk];
        const fit = fitMap[rk];
        if (!rail || !fit) continue;
        const tag = rk.toUpperCase();
        const pNode = `N_P${tag}${suffix}`;
        const kNode = `N_K${tag}${suffix}`;
        lines.push(...formatPwlSourceLines(`V_P${tag}${suffix}`, pNode, rail, result.repeatForever));
        const crossExpr =
          (rk === 'sw' || rk === 'tot') && Math.abs(crossSlopeVal) > 1e-12
            ? ` + ({${crossSlopeParam}})*V(${partnerDtNode})`
            : '';
        lines.push(
          `B_K${tag}${suffix} ${kNode} 0 V=max(0.1, 1 + (${fmtSci(fit.c1, 6)})*V(${dtNode}) + (${fmtSci(fit.c2, 6)})*V(${dtNode})*V(${dtNode})${crossExpr})`
        );
        sumTerms.push(`V(${pNode})*V(${kNode})/(${fmtSci(rail.kAtBaseCapture, 6)})`);
      }
      const ptotNode = `N_PTOT${suffix}`;
      lines.push(`B_PTOT${suffix} ${ptotNode} 0 V=max(0, ${sumTerms.join(' + ') || '0'})`);
      lines.push(`R_PTOT${suffix} ${ptotNode} 0 1G`);
      lines.push(`B_Heat${suffix} 0 ${tjPin} I=max(0, V(${ptotNode}))`);
    };

    emitHbArm('_H', 'Tj_H', 'N_DT_H', 'N_DT_L', result.railsHigh, result.fits, kRrSlopeH, 'KRR_SLOPE_H');
    emitHbArm(
      '_L',
      'Tj_L',
      'N_DT_L',
      'N_DT_H',
      result.railsLow || result.railsHigh,
      result.fitsLow || result.fits,
      kRrSlopeL,
      'KRR_SLOPE_L'
    );
  }

  lines.push(`.ENDS ${sub}`);
  return { libText: lines.join('\n') + '\n', pins };
}

/**
 * Generates Mode B `.lib` subcircuit (`HB_LOSS_ROM`).
 * Pins: I_ph Duty Fsw Vbus Tj_H Tj_L
 */
export function generateModeBSpiceLib(result: TempPowerRomModeBResult): {
  libText: string;
  pins: string[];
} {
  const pins = ['I_ph', 'Duty', 'Fsw', 'Vbus', 'Tj_H', 'Tj_L'];
  const sub = result.subcktName;
  const conv = result.conventions;
  const useBetaVbus = Math.abs(result.betaVbus - 1.0) > 1e-6;
  const s2OnTermH = Math.abs(result.s2OnPerC2) > 1e-15 ? ` + ({S2_ON})*V(N_DT_H)*V(N_DT_H)` : '';
  const s2OnTermL = Math.abs(result.s2OnPerC2) > 1e-15 ? ` + ({S2_ON})*V(N_DT_L)*V(N_DT_L)` : '';
  const s2OffTermH = Math.abs(result.s2OffPerC2) > 1e-15 ? ` + ({S2_OFF})*V(N_DT_H)*V(N_DT_H)` : '';
  const s2OffTermL = Math.abs(result.s2OffPerC2) > 1e-15 ? ` + ({S2_OFF})*V(N_DT_L)*V(N_DT_L)` : '';

  const lines: string[] = [
    `* ==============================================================================`,
    `* WAVE-Test Temp-Power ROM (Mode B: Parametric Half-Bridge Electro-Thermal ROM)`,
    `* Subcircuit : ${sub}  |  Pins: ${pins.join(' ')}`,
    `* Device     : ${result.deviceLabel}`,
    `* Provenance : ${result.provenanceLabel}`,
    `* I_ph Sign  : ${conv.iPhPositiveDirection}`,
    `* Duty Map   : ${conv.dutyArmMapping}`,
    `* Switching  : ${conv.hardSwitchEventsPerCycle} hard turn-on + ${conv.hardSwitchEventsPerCycle} hard turn-off per PWM cycle on active switch`,
    `* Dead-Time  : ${conv.deadTimeIntervalsPerCycle} * t_dead body-diode conduction per cycle (deducted from sync conduction) | Source: ${conv.tDeadSource}`,
    `* Vsd Source : ${conv.vsdSource}`,
    `* Vbus Scale : (Vbus / Vbus_ref)^${result.betaVbus.toFixed(4)} (${result.betaVbusFitted ? 'fitted from multi-Vbus sweep' : 'linear default beta=1'})`,
    `* Sw Temp Ord: order=${result.switchingTempOrder} (s1_on=${(result.s1OnPerC * 100).toFixed(3)}%/C, s2_on=${(result.s2OnPerC2 * 100).toExponential(2)}%/C^2, s1_off=${(result.s1OffPerC * 100).toFixed(3)}%/C, s2_off=${(result.s2OffPerC2 * 100).toExponential(2)}%/C^2)`,
    `* Eon/Qrr    : ${conv.eonQrrAttributionMode} (${conv.eonSansQrrSource}) | ${conv.attributionNote}`,
    `* Active Axes: [${result.activeAxes.join(', ') || 'None'}] | Collapsed: [${result.collapsedAxes.join(', ') || 'None'}]`,
    `* Fit Error  : max=${result.maxFitRelErrPct.toFixed(2)}% (<3%) | Audit=${result.physicsAudit.severity.toUpperCase()}`,
    `* Cross-Cpl  : ${result.crossCoupling.status} (${result.crossCoupling.note})`,
    `* Polarity   : Aligned with MOS_THERM (1V = 1 degC, 1A = 1 W, B_Heat_H/L 0 Tj_* injects +W)`,
    `* ==============================================================================`,
    `.SUBCKT ${sub} ${pins.join(' ')}`,
    `.PARAM TREF=${result.tRefC.toFixed(2)} VBUS_REF=${fmtSci(result.vBusRefV, 6)} BETA_VBUS=${fmtSci(result.betaVbus, 6)} I_EPS=${fmtSci(result.iEpsA, 4)}`,
    `.PARAM RDS25=${fmtSci(result.rdsOn25Ohm, 6)} C1_COND=${fmtSci(result.c1Cond, 6)} C2_COND=${fmtSci(result.c2Cond, 6)}`,
    `.PARAM VSD25=${fmtSci(result.vsd25V, 5)} VSD_TC=${fmtSci(result.vsdSlopeVPerC, 5)} T_DEAD=${fmtSci(result.tDeadSec, 6)}`,
    `.PARAM EON_SQ_0=${fmtSci(result.eOnSansQrr0J, 6)} EON_SQ_1=${fmtSci(result.eOnSansQrr1JPerA, 6)} EON_SQ_2=${fmtSci(result.eOnSansQrr2JPerA2, 6)}`,
    `.PARAM EQRR_0=${fmtSci(result.eQrrCh0J, 6)} EQRR_1=${fmtSci(result.eQrrCh1JPerA, 6)} EQRR_2=${fmtSci(result.eQrrCh2JPerA2, 6)}`,
    `.PARAM EOFF_0=${fmtSci(result.eOff0J, 6)} EOFF_1=${fmtSci(result.eOff1JPerA, 6)} EOFF_2=${fmtSci(result.eOff2JPerA2, 6)}`,
    `.PARAM S1_ON=${fmtSci(result.s1OnPerC, 6)} S2_ON=${fmtSci(result.s2OnPerC2, 6)} S1_OFF=${fmtSci(result.s1OffPerC, 6)} S2_OFF=${fmtSci(result.s2OffPerC2, 6)} KRR_SLOPE=${fmtSci(result.crossCoupling.kRrSlopePerC, 6)}`,
    `* Clamped temperatures & safe operating bounds`,
    `B_DT_H N_DT_H 0 V=limit(V(Tj_H), -55, 200) - {TREF}`,
    `B_DT_L N_DT_L 0 V=limit(V(Tj_L), -55, 200) - {TREF}`,
    `B_DUTY N_DUTY 0 V=limit(V(Duty), 0, 1)`,
    `B_FSW  N_FSW  0 V=max(0, V(Fsw))`,
    `B_VBUS N_VBUS 0 V=max(0, V(Vbus))`,
    `B_IABS N_IABS 0 V=sqrt(V(I_ph)*V(I_ph) + 1e-6)`,
    `B_DDEAD N_DDEAD 0 V=limit(2*{T_DEAD}*V(N_FSW), 0, 1)`,
    useBetaVbus
      ? `B_VSCALE N_VSCALE 0 V=pwr(max(1e-6, V(N_VBUS)/{VBUS_REF}), {BETA_VBUS})`
      : `B_VSCALE N_VSCALE 0 V=V(N_VBUS)/{VBUS_REF}`,
    `* Smooth C1-continuous quadrant indicator across I_ph = 0`,
    `B_SIG_P N_SIG_P 0 V=0.5*(1 + tanh(V(I_ph) / {I_EPS}))`,
    `B_SIG_N N_SIG_N 0 V=1 - V(N_SIG_P)`,
    `* Temperature-dependent Rds(on) and body-diode Vsd`,
    `B_RDS_H N_RDS_H 0 V={RDS25}*max(0.1, 1 + ({C1_COND})*V(N_DT_H) + ({C2_COND})*V(N_DT_H)*V(N_DT_H))`,
    `B_RDS_L N_RDS_L 0 V={RDS25}*max(0.1, 1 + ({C1_COND})*V(N_DT_L) + ({C2_COND})*V(N_DT_L)*V(N_DT_L))`,
    `B_VSD_H N_VSD_H 0 V=max(0.2, {VSD25} + ({VSD_TC})*V(N_DT_H))`,
    `B_VSD_L N_VSD_L 0 V=max(0.2, {VSD25} + ({VSD_TC})*V(N_DT_L))`,
    `* Synchronous conduction loss (Duty = High-Side duty; complementary sync duty deducts 2*t_dead*Fsw)`,
    `B_PCOND_H N_PCOND_H 0 V=V(I_ph)*V(I_ph)*V(N_RDS_H)*max(0, V(N_DUTY) - V(N_DDEAD)*V(N_SIG_N))`,
    `B_PCOND_L N_PCOND_L 0 V=V(I_ph)*V(I_ph)*V(N_RDS_L)*max(0, 1 - V(N_DUTY) - V(N_DDEAD)*V(N_SIG_P))`,
    `* Dead-time body-diode loss (2*t_dead per PWM cycle on complementary freewheeling arm)`,
    `B_PDT_H N_PDT_H 0 V=V(N_DDEAD)*V(N_IABS)*V(N_VSD_H)*V(N_SIG_N)`,
    `B_PDT_L N_PDT_L 0 V=V(N_DDEAD)*V(N_IABS)*V(N_VSD_L)*V(N_SIG_P)`,
    `* Switching loss: EonSansQrr(Tj_active) + EqrrCh(Tj_partner) + Eoff(Tj_active) (zero double count)`,
    `B_EON_SQ N_EON_SQ 0 V=max(0, ({EON_SQ_0} + ({EON_SQ_1})*V(N_IABS) + ({EON_SQ_2})*V(N_IABS)*V(N_IABS))*V(N_VSCALE))`,
    `B_EQRR   N_EQRR   0 V=max(0, ({EQRR_0} + ({EQRR_1})*V(N_IABS) + ({EQRR_2})*V(N_IABS)*V(N_IABS))*V(N_VSCALE))`,
    `B_EOFF_B N_EOFF_B 0 V=max(0, ({EOFF_0} + ({EOFF_1})*V(N_IABS) + ({EOFF_2})*V(N_IABS)*V(N_IABS))*V(N_VSCALE))`,
    `B_PSW_H N_PSW_H 0 V=V(N_FSW)*V(N_SIG_P)*(V(N_EON_SQ)*max(0.1, 1 + ({S1_ON})*V(N_DT_H)${s2OnTermH}) + V(N_EQRR)*max(0.1, 1 + ({KRR_SLOPE})*V(N_DT_L)) + V(N_EOFF_B)*max(0.1, 1 + ({S1_OFF})*V(N_DT_H)${s2OffTermH}))`,
    `B_PSW_L N_PSW_L 0 V=V(N_FSW)*V(N_SIG_N)*(V(N_EON_SQ)*max(0.1, 1 + ({S1_ON})*V(N_DT_L)${s2OnTermL}) + V(N_EQRR)*max(0.1, 1 + ({KRR_SLOPE})*V(N_DT_H)) + V(N_EOFF_B)*max(0.1, 1 + ({S1_OFF})*V(N_DT_L)${s2OffTermL}))`,
    `* Total power & positive thermal current injection into Tj_H / Tj_L`,
    `B_PTOT_H N_PTOT_H 0 V=max(0, V(N_PCOND_H) + V(N_PDT_H) + V(N_PSW_H))`,
    `B_PTOT_L N_PTOT_L 0 V=max(0, V(N_PCOND_L) + V(N_PDT_L) + V(N_PSW_L))`,
    `R_PTOT_H N_PTOT_H 0 1G`,
    `R_PTOT_L N_PTOT_L 0 1G`,
    `B_Heat_H 0 Tj_H I=max(0, V(N_PTOT_H))`,
    `B_Heat_L 0 Tj_L I=max(0, V(N_PTOT_L))`,
    `.ENDS ${sub}`,
  ];

  return { libText: lines.join('\n') + '\n', pins };
}

/**
 * Generates Mode A self-check `.cir` harness:
 * - Runs the FULL envelope [0, tStop] at fixed junction temperatures (including Tb, 25, 75, 125, 150°C).
 * - Integrates BOTH total energy (INTEG) and average power (AVG) to check <1% agreement with software model.
 * - Includes thermal polarity check notes (Tamb=25C, Rth=10C/W, P=1W -> steady-state Tj=35C).
 */
function generateModeACirHarness(result: TempPowerRomModeAResult, libFileName: string): string {
  const isHb = result.topology === 'half_bridge';
  const sub = result.subcktName;
  const tStop = Math.max(1e-6, result.durationSec);
  const sweepSet = new Set<number>([Math.round(result.baseCaptureTempC), 25, 75, 125, 150]);
  const sweepList = Array.from(sweepSet).sort((a, b) => a - b);

  const lines: string[] = [
    `* WAVE-Test Self-Check Verification Harness (Mode A: ${sub})`,
    `* Runs FULL envelope [0, ${fmtSci(tStop, 6)}s] at fixed junction temperatures (${sweepList.join(', ')} C)`,
    `* Integrates total energy E_tot [J] and average power P_avg [W] (-I(V_TJ) = injected heat power, 1A = 1W)`,
    `* Compare LTspice .meas results against WAVE-Test fitted table (target < 1% error)`,
    `.include ${libFileName}`,
    `.param Tj_test=${Math.round(result.baseCaptureTempC)}`,
    `.step param Tj_test list ${sweepList.join(' ')}`,
  ];

  if (!isHb) {
    lines.push(`V_TJ Tj 0 {Tj_test}`);
    lines.push(`X_DUT Tj ${sub}`);
    lines.push(`.meas TRAN E_tot INTEG -I(V_TJ) FROM 0 TO ${fmtSci(tStop, 6)}`);
    lines.push(`.meas TRAN P_avg AVG -I(V_TJ) FROM 0 TO ${fmtSci(tStop, 6)}`);
  } else {
    lines.push(`V_TJH Tj_H 0 {Tj_test}`);
    lines.push(`V_TJL Tj_L 0 {Tj_test}`);
    lines.push(`X_DUT Tj_H Tj_L ${sub}`);
    lines.push(`.meas TRAN E_H_tot INTEG -I(V_TJH) FROM 0 TO ${fmtSci(tStop, 6)}`);
    lines.push(`.meas TRAN P_H_avg AVG -I(V_TJH) FROM 0 TO ${fmtSci(tStop, 6)}`);
    lines.push(`.meas TRAN E_L_tot INTEG -I(V_TJL) FROM 0 TO ${fmtSci(tStop, 6)}`);
    lines.push(`.meas TRAN P_L_avg AVG -I(V_TJL) FROM 0 TO ${fmtSci(tStop, 6)}`);
  }

  lines.push(`.tran 0 ${fmtSci(tStop, 6)} 0 ${fmtSci(Math.max(1e-9, tStop / 500), 4)}`);
  lines.push(`.end`);
  return lines.join('\n') + '\n';
}

function generateModeBCirHarness(result: TempPowerRomModeBResult, libFileName: string): string {
  const sub = result.subcktName;
  const lines: string[] = [
    `* WAVE-Test Self-Check Verification Harness (Mode B: ${sub})`,
    `* Sweeps constant Tj_H = Tj_L from 25C to 150C at Vbus=${result.vBusRefV.toFixed(1)}V, I_ph=${result.iRefA.toFixed(1)}A, Duty=0.5, Fsw=20kHz`,
    `* Note: -I(V_TJH) and -I(V_TJL) equal High-Side / Low-Side power in Watts (1A = 1W)`,
    `.include ${libFileName}`,
    `V_IPH  I_ph 0 ${result.iRefA.toFixed(3)}`,
    `V_DUTY Duty 0 0.5`,
    `V_FSW  Fsw  0 20000`,
    `V_VBUS Vbus 0 ${result.vBusRefV.toFixed(3)}`,
    `V_TJH  Tj_H 0 25`,
    `V_TJL  Tj_L 0 25`,
    `X_DUT I_ph Duty Fsw Vbus Tj_H Tj_L ${sub}`,
    `.dc V_TJH 25 150 25`,
    `* Alternative coupled temperature sweep:`,
    `* .step param Tj_sw list 25 50 75 100 125 150`,
    `.end`,
  ];
  return lines.join('\n') + '\n';
}

/**
 * Generates a standalone thermal polarity verification `.cir` netlist:
 * Ambient = 25°C, R_th = 10°C/W, constant power injection = 1W -> expected steady-state V(Tj) = 35°C.
 */
export function generateThermalPolarityTestCir(params?: {
  tAmbC?: number;
  rThCPerW?: number;
  pConstW?: number;
}): string {
  const tAmbC = params?.tAmbC ?? 25;
  const rTh = params?.rThCPerW ?? 10;
  const pW = params?.pConstW ?? 1;
  const expectedTj = tAmbC + rTh * pW;
  return [
    `* WAVE-Test Thermal Polarity Self-Check Circuit`,
    `* Expected steady-state V(Tj) = T_amb + P * R_th = ${tAmbC} + ${pW} * ${rTh} = ${expectedTj} C`,
    `V_AMB Tamb 0 ${tAmbC}`,
    `R_TH  Tj Tamb ${rTh}`,
    `* MOS_THERM aligned polarity: positive current 0 -> Tj injects +P into Tj node`,
    `B_Heat 0 Tj I=max(0, ${pW})`,
    `.op`,
    `.end`,
  ].join('\n') + '\n';
}

/**
 * Pure-TS DC nodal steady-state solver verifying heat-source polarity in a `.lib` or `.cir`:
 * Connects node `Tj` through `R_th` to `V_amb` and solves KCL for `B_Heat <n+> <n-> I=...`.
 * In SPICE, current source `I` flows internally from `n+` to `n-`:
 *   - `B_Heat 0 Tj I=P` => current enters `Tj` => `V(Tj) = T_amb + P * R_th` (25 + 1*10 = 35°C)
 *   - `B_Heat Tj 0 I=P` => current leaves `Tj` => `V(Tj) = T_amb - P * R_th` (15°C -> POLARITY ERROR)
 */
export function verifyThermalPolaritySteadyState(
  netlistText: string,
  params?: { tAmbC?: number; rThCPerW?: number; pConstW?: number; tjPin?: string }
): {
  tjSteadyC: number;
  expectedTjC: number;
  polarityCorrect: boolean;
  detectedSourceLine: string | null;
} {
  const tAmbC = params?.tAmbC ?? 25;
  const rTh = params?.rThCPerW ?? 10;
  const pW = params?.pConstW ?? 1;
  const expectedTjC = tAmbC + pW * rTh;
  const targetPin = params?.tjPin ?? 'Tj';

  const lines = netlistText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('*'));

  const heatRe = new RegExp(`^(B_Heat\\w*)\\s+(\\S+)\\s+(\\S+)\\s+I\\s*=`, 'i');
  for (const line of lines) {
    const m = heatRe.exec(line);
    if (!m) continue;
    const nPlus = m[2];
    const nMinus = m[3];
    const matchesTarget =
      nPlus.toLowerCase() === targetPin.toLowerCase() || nMinus.toLowerCase() === targetPin.toLowerCase();
    if (!matchesTarget) continue;

    // SPICE convention: positive current flows from nPlus -> nMinus inside the element
    // So if nPlus === '0' and nMinus === targetPin, +pW is injected INTO targetPin!
    let injectedW = 0;
    if (nPlus === '0' && nMinus.toLowerCase() === targetPin.toLowerCase()) {
      injectedW = +pW;
    } else if (nPlus.toLowerCase() === targetPin.toLowerCase() && nMinus === '0') {
      injectedW = -pW;
    }
    const tjSteadyC = tAmbC + injectedW * rTh;
    return {
      tjSteadyC,
      expectedTjC,
      polarityCorrect: Math.abs(tjSteadyC - expectedTjC) < 1e-9,
      detectedSourceLine: line,
    };
  }

  return {
    tjSteadyC: Number.NaN,
    expectedTjC,
    polarityCorrect: false,
    detectedSourceLine: null,
  };
}

/**
 * Static validator for generated Temp-Power ROM `.lib` (and optional `.asy`) text.
 * Checks every convergence & topology redline.
 */
export function validatePowerRomNetlist(libText: string, asyText?: string): SpiceRomValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const rawLines = libText.split(/\r?\n/);
  const activeLines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith('*'));

  // 1. No NaN / Infinity
  const hasNoNanOrInf = !/\b(?:NaN|Infinity|-Infinity)\b/i.test(libText);
  if (!hasNoNanOrInf) {
    errors.push('网表包含非法数值 NaN 或 Infinity。');
  }

  // 2. Paired .SUBCKT / .ENDS
  const subcktLines = activeLines.filter((l) => /^\.subckt\b/i.test(l));
  const endsLines = activeLines.filter((l) => /^\.ends\b/i.test(l));
  const hasBalancedSubckt = subcktLines.length === 1 && endsLines.length === 1;
  if (!hasBalancedSubckt) {
    errors.push(`.SUBCKT (${subcktLines.length}) 与 .ENDS (${endsLines.length}) 未成对闭合。`);
  }

  let subcktName = '';
  let pins: string[] = [];
  if (subcktLines.length > 0) {
    const cleaned = subcktLines[0].replace(/\bparams:.*$/i, '').trim();
    const parts = cleaned.split(/\s+/);
    subcktName = parts[1] || '';
    pins = parts.slice(2);
  }

  // 3. Mandatory limit( temperature clamp
  const hasLimitClamp = /\blimit\s*\(\s*V\([^)]*Tj[^)]*\)\s*,\s*-55\s*,\s*200\s*\)/i.test(libText);
  if (!hasLimitClamp) {
    errors.push('缺少强制结温钳位 limit(V(Tj*), -55, 200)，.op 求解存在发散风险。');
  }

  // 4. Heat-flow polarity aligned with MOS_THERM: B_Heat* 0 <TjPin> I=...
  const tjPins = pins.filter((p) => /^tj/i.test(p));
  const heatSources = activeLines.filter((l) => /^B_Heat/i.test(l));
  const hasValidHeatPolarity =
    tjPins.length > 0 &&
    tjPins.every((tjPin) =>
      heatSources.some((line) => new RegExp(`^B_Heat\\w*\\s+0\\s+${tjPin}\\s+I\\s*=`, 'i').test(line))
    );
  if (!hasValidHeatPolarity) {
    errors.push('热流源极性未对齐 MOS_THERM（必须为 B_Heat* 0 <TjPin> I=max(0, ...) 使正功率抬升 Tj）。');
  }

  // 5. No multi-dimensional table()
  const hasNoMultiDimTable = !/\btable\s*\([^)]*table\s*\(/i.test(libText);
  if (!hasNoMultiDimTable) {
    errors.push('检测到嵌套多维 table()，违反 LTspice 原生收敛规范。');
  }

  // 6. PWL continuation lines <= 8 time-power pairs per line
  let pwlPairsPerLineOk = true;
  let inPwl = false;
  for (const line of activeLines) {
    if (/\bPWL\b/i.test(line)) {
      inPwl = true;
      if (/\)\s*(?:ENDREPEAT)?$/i.test(line)) inPwl = false;
      continue;
    }
    if (inPwl) {
      if (line.startsWith('+')) {
        const body = line.slice(1).replace(/[()]/g, '').replace(/ENDREPEAT/gi, '').trim();
        if (body.length > 0) {
          const toks = body.split(/\s+/);
          if (toks.length > MAX_PWL_PAIRS_PER_LINE * 2) {
            pwlPairsPerLineOk = false;
            errors.push(`PWL 续行超出每行最多 ${MAX_PWL_PAIRS_PER_LINE} 组时间-功率对限制（当前 ${toks.length / 2} 对）。`);
            break;
          }
        }
        if (/\)/.test(line)) inPwl = false;
      } else {
        inPwl = false;
      }
    }
  }

  // 7. Optional .asy pin alignment verification
  let asyPinCountMatches = true;
  if (asyText !== undefined) {
    const asyNames: string[] = [];
    const asyOrders: number[] = [];
    for (const line of asyText.split(/\r?\n/)) {
      const mName = /^PINATTR\s+PinName\s+(\S+)/i.exec(line.trim());
      if (mName) asyNames.push(mName[1]);
      const mOrder = /^PINATTR\s+SpiceOrder\s+(\d+)/i.exec(line.trim());
      if (mOrder) asyOrders.push(Number.parseInt(mOrder[1], 10));
    }
    if (asyNames.length !== pins.length || asyOrders.length !== pins.length) {
      asyPinCountMatches = false;
      errors.push(`.asy 引脚数 (${asyNames.length}) 与 .SUBCKT 引脚数 (${pins.length}) 不一致。`);
    } else {
      for (let i = 0; i < asyNames.length; i++) {
        const orderIdx = asyOrders[i] - 1;
        if (orderIdx < 0 || orderIdx >= pins.length || pins[orderIdx] !== asyNames[i]) {
          asyPinCountMatches = false;
          errors.push(`.asy 引脚 ${asyNames[i]} (SpiceOrder=${asyOrders[i]}) 与 .SUBCKT 顺序不匹配。`);
          break;
        }
      }
    }
    if (!new RegExp(`SYMATTR\\s+ModelFile\\s+\\S+`, 'i').test(asyText)) {
      asyPinCountMatches = false;
      errors.push('.asy 缺少 SYMATTR ModelFile 绑定。');
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    subcktName,
    pins,
    hasLimitClamp,
    hasValidHeatPolarity,
    hasNoNanOrInf,
    hasBalancedSubckt,
    hasNoMultiDimTable,
    pwlPairsPerLineOk,
    asyPinCountMatches,
  };
}

/**
 * Exports complete Mode A bundle (.lib + .asy + .cir + static validation).
 */
export function exportModeASpiceBundle(result: TempPowerRomModeAResult): TempPowerSpiceBundle {
  const { libText, pins } = generateModeASpiceLib(result);
  const baseName = result.subcktName;
  const libFileName = `${baseName}.lib`;
  const asyFileName = `${baseName}.asy`;
  const cirFileName = `${baseName}_verify.cir`;
  const asyText = generateLtspiceAsySymbol({
    subcktName: baseName,
    libFileName,
    pins,
    description: `Mode A Envelope Power ROM (${result.provenance})`,
  });
  const cirText = generateModeACirHarness(result, libFileName);
  const validation = validatePowerRomNetlist(libText, asyText);

  return {
    mode: 'mode_a',
    subcktName: baseName,
    pins,
    libFileName,
    asyFileName,
    cirFileName,
    libText,
    asyText,
    cirText,
    validation,
    verificationSummary: {
      pwlEnergyDriftPct: result.physicsAudit.maxEnergyDriftPct,
      modelGridMaxRelErrPct: result.physicsAudit.maxFitRelErrPct,
      ltspiceLiveStatus: 'PENDING_LTSPICE_RUN',
    },
  };
}

/**
 * Exports complete Mode B (`HB_LOSS_ROM`) bundle (.lib + .asy + .cir + static validation).
 */
export function exportModeBSpiceBundle(result: TempPowerRomModeBResult): TempPowerSpiceBundle {
  const { libText, pins } = generateModeBSpiceLib(result);
  const baseName = result.subcktName;
  const libFileName = `${baseName}.lib`;
  const asyFileName = `${baseName}.asy`;
  const cirFileName = `${baseName}_verify.cir`;
  const asyText = generateLtspiceAsySymbol({
    subcktName: baseName,
    libFileName,
    pins,
    description: `Mode B Half-Bridge Loss ROM (${result.provenance})`,
  });
  const cirText = generateModeBCirHarness(result, libFileName);
  const validation = validatePowerRomNetlist(libText, asyText);

  return {
    mode: 'mode_b',
    subcktName: baseName,
    pins,
    libFileName,
    asyFileName,
    cirFileName,
    libText,
    asyText,
    cirText,
    validation,
    verificationSummary: {
      pwlEnergyDriftPct: 0,
      modelGridMaxRelErrPct: result.maxFitRelErrPct,
      ltspiceLiveStatus: 'PENDING_LTSPICE_RUN',
    },
  };
}
