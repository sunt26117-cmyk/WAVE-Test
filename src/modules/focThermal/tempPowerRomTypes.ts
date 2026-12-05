/**
 * WAVE-Test Temperature-Dependent Power Behavioral Model (Temp-Power ROM)
 * Core Type Definitions for Mode A (Envelope x Tj(t)) & Mode B (HB_LOSS_ROM).
 * Pure TypeScript module — zero DOM dependencies.
 */

import type { WaveformChannel } from '../../types/models';
import type { DptOperatingPoint } from '../dptAnalyzer';
import type { NonlinearEossCurve } from '../thermalEngine';
import type { RdsOnTempCurve } from './types';

export type PowerSourceMode = 'silicon_direct' | 'port_vds_ids';
export type PowerRailKey = 'cond' | 'sw' | 'dt' | 'tot';
export type PowerRailSplitMode = 'three_rail' | 'single_tot';
export type RomTopologyMode = 'single_mos' | 'half_bridge';

export type TempModelProvenance =
  | 'MEASURED_MULTI_TEMP_QUADRATIC'
  | 'MEASURED_MULTI_TEMP_LINEAR'
  | 'ESTIMATED_SINGLE_TEMP_COEFF'
  | 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE'
  | 'DEGRADED_LINEAR_SAFEGUARD';

export type ComponentTempProvenance =
  | 'MEASURED_MULTI_TEMP'
  | 'ESTIMATED_EXTERNAL_COEFF'
  | 'FIXED_BASELINE_UNKNOWN_TEMP_RESPONSE'
  | 'DEGRADED_LINEAR_SAFEGUARD';

export type TempLabelProvenance =
  | 'step_param'
  | 'log_matched'
  | 'channel_label'
  | 'user_mapped'
  | 'unverified';

export type CrossCouplingStatus =
  | 'IDENTIFIED_OFF_DIAGONAL'
  | 'DEGRADED_DIAGONAL_ONLY'
  | 'DEGRADED_INSUFFICIENT_RANK'
  | 'DEGRADED_NO_RECOVERY_METRIC'
  | 'DEGRADED_MANUAL_COEFF'
  | 'NOT_APPLICABLE';

export interface StepRecoveryMeasurement {
  qRrNc?: number;
  eRecUj?: number;
  sourceNote?: string;
}

export interface TempStepWaveform {
  id: string;
  label?: string;
  /** Primary (or High-Side) junction temperature in °C. */
  tjC: number;
  /** Optional partner (Low-Side) junction temperature in °C for half-bridge cross-coupling. */
  tjLowC?: number;
  /** How this temperature label was verified (never inferred from bare Run number). */
  tempProvenance?: TempLabelProvenance;
  powerSource: PowerSourceMode;
  /** Direct silicon power channel (W) for `silicon_direct` mode (High-Side in half-bridge). */
  pSilicon?: WaveformChannel;
  /** Optional Low-Side silicon power channel (W) for half-bridge `silicon_direct` mode. */
  pSiliconLow?: WaveformChannel;
  /** Port drain-source voltage channel (V) for `port_vds_ids` and/or rail classification. */
  vds?: WaveformChannel;
  /** Port drain current channel (A) for `port_vds_ids`. */
  ids?: WaveformChannel;
  /** Optional Low-Side port drain-source voltage channel (V) for half-bridge `port_vds_ids`. */
  vdsLow?: WaveformChannel;
  /** Optional Low-Side port drain current channel (A) for half-bridge `port_vds_ids`. */
  idsLow?: WaveformChannel;
  /** Optional gate-source voltage channel (V); omitting degrades cleanly to single `tot` rail. */
  vgs?: WaveformChannel;
  /** Optional Low-Side gate-source voltage channel (V) for half-bridge. */
  vgsLow?: WaveformChannel;
  /** Optional explicit reverse-recovery measurement for validating Qrr cross-coupling. */
  recoveryMeasurement?: StepRecoveryMeasurement;
  /** Parsed `.step` numeric metadata from LTspice `.raw`/`.txt`/`.log` if available. */
  stepParams?: Record<string, number>;
}

/**
 * Single-temperature external coefficient inputs strictly scoped by loss component.
 * - `c1CondPerC / c2CondPerC2` (e.g. from Rds(on)-Tj) are applied ONLY to the identifiable `cond` rail.
 * - `c1TotPerC / c2TotPerC2` are applied ONLY to single-rail `tot` when explicitly sourced by the user.
 */
export interface SingleTempFallbackCoeffs {
  c1CondPerC?: number;
  c2CondPerC2?: number;
  condSourceNote?: string;
  condApplicability?: string;
  s1SwPerC?: number;
  s2SwPerC2?: number;
  swSourceNote?: string;
  swApplicability?: string;
  d1DtPerC?: number;
  d2DtPerC2?: number;
  dtSourceNote?: string;
  dtApplicability?: string;
  /** Explicit sourced total-power temperature coefficient for single-rail `tot` only. */
  c1TotPerC?: number;
  c2TotPerC2?: number;
  totSourceNote?: string;
  totApplicability?: string;
  qrrCrossSlopePerC?: number;
  sourceNote?: string;
}

export interface TempPowerRomModeAOptions {
  topology?: RomTopologyMode;
  tRefC?: number;
  tStart?: number;
  tEnd?: number;
  /** Envelope averaging window in seconds; omitted = auto-detect from PWM period / duration. */
  envelopeWindowSec?: number;
  /** Maximum PWL vertices per rail after energy-conserving RDP compression (default 200). */
  maxPwlPoints?: number;
  /** Maximum allowed integral energy drift (%) before auto-refinement (default 0.5%). */
  energyTolerancePct?: number;
  /** Wrap PWL in LTspice REPEAT FOREVER (...) ENDREPEAT for steady-state cyclic replay. */
  repeatForever?: boolean;
  /** Probe deskew (ns) applied in `port_vds_ids` mode. */
  deskewNs?: number;
  /** Coss stored energy (µJ) for half-bridge Eoff/Eon heat transfer correction in `port_vds_ids` mode. */
  eossUj?: number;
  /** Optional nonlinear Eoss(V)/Qoss(V) curve for voltage-accurate Coss energy stripping in `port_vds_ids` mode. */
  eossCurve?: NonlinearEossCurve;
  /** Optional gate threshold (V) for three-state segmentation. */
  vgsThresholdV?: number;
  /** Optional on-state Vds threshold (V) for three-state segmentation. */
  vdsOnThresholdV?: number;
  /** External temperature coefficients used when only 1 temperature point is provided. */
  singleTempFallback?: SingleTempFallbackCoeffs;
  /** Exported `.SUBCKT` identifier (default MOS_LOSS_ENV or HB_LOSS_ENV). */
  subcktName?: string;
  /** Human-readable device / test label written to `.lib` comments. */
  deviceLabel?: string;
  /** Optional channel truncation warning forwarded from LTspice parser. */
  truncatedChannelHint?: string;
}

export interface PowerRailPoint {
  t: number;
  p: number;
}

export interface CompressedPowerRail {
  rail: PowerRailKey;
  /** Compressed PWL envelope `P_base(t)` captured at `baseCaptureTempC` (Tb). */
  points: PowerRailPoint[];
  /** Junction temperature Tb (°C) at which `P_base(t)` was captured. */
  baseCaptureTempC: number;
  /** Optional partner junction temperature Tb_partner (°C) at capture for half-bridge. */
  baseCaptureTempPartnerC?: number;
  /** Temperature multiplier evaluated at capture temperature: k(Tb) normalized to 25°C. */
  kAtBaseCapture: number;
  originalPointCount: number;
  compressedPointCount: number;
  energyOrigJ: number;
  energyPwlJ: number;
  energyErrorPct: number;
  meanPowerW: number;
  peakPowerW: number;
}

export interface TempFitSamplePoint {
  tjC: number;
  tjLowC?: number;
  pMeanW: number;
  kMeasured: number;
  kPredicted: number;
  relErrPct: number;
  windowMaxRelErrPct?: number;
  windowRmseRelErrPct?: number;
}

export interface TempPolyFit {
  rail: PowerRailKey;
  tRefC: number;
  pRefW: number;
  c1: number;
  c2: number;
  order: 0 | 1 | 2;
  /** Whole-segment integral energy max relative error (%). */
  maxRelErrPct: number;
  maxIntegralRelErrPct: number;
  rmseRelPct: number;
  /** Aligned window-by-window error across temperature steps (%). */
  maxWindowRelErrPct?: number;
  rmseWindowRelErrPct?: number;
  downgradedToLinear: boolean;
  downgradeReason?: string;
  componentProvenance: ComponentTempProvenance;
  sourceNote: string;
  applicability: string;
  samplePoints: TempFitSamplePoint[];
}

export interface CrossCouplingFit {
  status: CrossCouplingStatus;
  /** Distinguishes independent Qrr/Erec-verified attribution vs isolated sw-rail partner sensitivity only. */
  attributionKind?: 'qrr_verified' | 'sw_partner_sensitivity_only' | 'none';
  kRrSlopePerC: number;
  /** Independent Qrr/Erec partner-temperature slope (/°C) when explicit recovery measurements are provided. */
  recoveryEvidenceSlopePerC?: number;
  offDiagonalCount: number;
  hasRecoveryMetric: boolean;
  rankVerified: boolean;
  note: string;
}

export interface PhysicsAuditCheck {
  key: 'fit_accuracy' | 'positivity_range' | 'cond_monotonic' | 'energy_conservation' | 'cross_coupling';
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface TempPowerPhysicsAudit {
  passed: boolean;
  severity: 'ok' | 'warn' | 'error';
  maxFitRelErrPct: number;
  minMultiplierInRange: number;
  condStrictlyMonotonic: boolean;
  maxEnergyDriftPct: number;
  checks: PhysicsAuditCheck[];
  warnings: string[];
}

export interface ModeARunCoverage {
  participatingRuns: number;
  distinctTempsC: number[];
  runs: Array<{
    id: string;
    label: string;
    tjC: number;
    tjLowC?: number;
    provenance: TempLabelProvenance;
  }>;
  truncatedHint?: string;
}

export interface TempPowerRomModeAResult {
  topology: RomTopologyMode;
  powerSource: PowerSourceMode;
  splitMode: PowerRailSplitMode;
  provenance: TempModelProvenance;
  provenanceLabel: string;
  /** True when single-temp total-power mode had no sourced temp coefficient (exported fixed-temp baseline). */
  totalPowerTempResponseUnknown: boolean;
  tRefC: number;
  /** Actual capture temperature Tb (°C) of the PWL baseline envelope `P_base(t)`. */
  baseCaptureTempC: number;
  baseCaptureTempLowC?: number;
  durationSec: number;
  envelopeWindowSec: number;
  repeatForever: boolean;
  tempPointsC: number[];
  runCoverage: ModeARunCoverage;
  /** Whole-segment integral energy max error across multi-temp steps (%). */
  maxIntegralRelErrPct: number;
  /** Aligned window-by-window max relative error across multi-temp steps (%). */
  maxWindowRelErrPct: number;
  /** Aligned window-by-window RMSE across multi-temp steps (%). */
  rmseWindowRelErrPct: number;
  /** Reliability status of multi-run window-by-window alignment (detects duration or phase mismatch). */
  windowAlignmentStatus: 'aligned' | 'duration_mismatch' | 'phase_misaligned' | 'single_temp';
  windowAlignmentNote?: string;
  railsHigh: Partial<Record<PowerRailKey, CompressedPowerRail>>;
  railsLow?: Partial<Record<PowerRailKey, CompressedPowerRail>>;
  fits: Partial<Record<PowerRailKey, TempPolyFit>>;
  fitsLow?: Partial<Record<PowerRailKey, TempPolyFit>>;
  crossCoupling: CrossCouplingFit;
  crossCouplingLow?: CrossCouplingFit;
  physicsAudit: TempPowerPhysicsAudit;
  eossAppliedUj: number;
  zvsTurnOnCount?: number;
  warnings: string[];
  subcktName: string;
  deviceLabel: string;
}

export interface RdsTempSample {
  tjC: number;
  rdsMohm?: number;
  ratioTo25C?: number;
}

export interface TempPowerRomModeBInput {
  dptPoints: DptOperatingPoint[];
  rdsOn25Mohm: number;
  /** Optional multi-temperature Rds(on) points for quadratic fitting & Tab 4 curve export. */
  rdsTempSamples?: RdsTempSample[];
  /** Linear temperature coefficient (/°C), e.g. 0.0045, used when rdsTempSamples has < 2 points. */
  rdsAlphaPerC?: number;
  /** Optional quadratic Rds(on) coefficient (/°C²). */
  rdsC2PerC2?: number;
  /** Body diode forward voltage drop at 25°C (V). */
  vsd25V: number;
  /** Body diode voltage temperature coefficient (V/°C), typically -0.002 V/°C. */
  vsdTempCoeffVPerC?: number;
  /** Provenance / source note for Vsd (e.g. datasheet / measured / user_input). */
  vsdSource?: string;
  /** Dead time per switching transition (ns). */
  tDeadNs: number;
  /** Provenance / source note for t_dead (e.g. gate-driver config / measured). */
  tDeadSource?: string;
  /** Reference bus voltage (V); defaults to median/mean of DPT points. */
  vBusRefV?: number;
  /** Reference load current (A); defaults to median/mean of DPT points. */
  iRefA?: number;
  /** Smooth tanh transition half-width across I_ph = 0 (A, default 0.5 A). */
  iEpsA?: number;
  /** Optional explicit partner-temperature Qrr slope (/°C) when off-diagonal DPT data is unavailable. */
  qrrCrossSlopePerC?: number;
  /** Optional off-diagonal DPT points with explicit partner (freewheeling diode) temperature. */
  dptCrossPoints?: Array<{
    tjActiveC: number;
    tjFreewheelC: number;
    eOnUj: number;
    eOnSansQrrUj?: number;
    qRrNc: number;
    vBusV: number;
    iLoadA: number;
  }>;
  /** Provenance source of the input DPT/static dataset. */
  sampleSource?: 'user_import' | 'simulation' | 'measured';
  /** Reference gate voltage (V) for Tab 4 Rds(on)-Tj schema sync (default 10 V). */
  referenceGateVoltageV?: number;
  subcktName?: string;
  deviceLabel?: string;
}

export interface ModeBPhysicalConventions {
  iPhPositiveDirection: string;
  dutyArmMapping: string;
  hardSwitchEventsPerCycle: number;
  deadTimeIntervalsPerCycle: number;
  deadTimeDeductedFromSyncConduction: boolean;
  tDeadSource: string;
  vsdSource: string;
  eonQrrAttributionMode: 'separated_eon_sans_qrr' | 'lumped_eon_no_double_count';
  eonSansQrrSource: 'dpt_measured' | 'dpt_input' | 'estimated_from_qrr' | 'lumped_eon';
  attributionNote: string;
}

export interface TempPowerRomModeBResult {
  subcktName: string;
  deviceLabel: string;
  provenance: TempModelProvenance;
  provenanceLabel: string;
  conventions: ModeBPhysicalConventions;
  tRefC: number;
  vBusRefV: number;
  /** Voltage scaling exponent beta in (Vbus / Vbus_ref)^beta (defaults to 1.0 unless multi-voltage sweep supports fitting). */
  betaVbus: number;
  betaVbusFitted: boolean;
  iRefA: number;
  rdsOn25Ohm: number;
  c1Cond: number;
  c2Cond: number;
  rdsOrder: 0 | 1 | 2;
  vsd25V: number;
  vsdSlopeVPerC: number;
  tDeadSec: number;
  /** Total E_on(I, Vbus, Tref) = (eOn0 + eOn1*|I| + eOn2*I^2) * (Vbus / VbusRef)^betaVbus [J] */
  eOn0J: number;
  eOn1JPerA: number;
  eOn2JPerA2: number;
  /** Traceable E_on without Qrr channel contribution (equals eOn* when lumped). */
  eOnSansQrr0J: number;
  eOnSansQrr1JPerA: number;
  eOnSansQrr2JPerA2: number;
  /** Channel Qrr energy attributed to active switch turn-on, modulated by partner diode Tj_fw (0 when lumped). */
  eQrrCh0J: number;
  eQrrCh1JPerA: number;
  eQrrCh2JPerA2: number;
  /** E_off(I, Vbus, Tref) = (eOff0 + eOff1*|I| + eOff2*I^2) * (Vbus / VbusRef)^betaVbus [J] */
  eOff0J: number;
  eOff1JPerA: number;
  eOff2JPerA2: number;
  s1OnPerC: number;
  s2OnPerC2: number;
  s1OffPerC: number;
  s2OffPerC2: number;
  switchingTempOrder: 0 | 1 | 2;
  qrrRefC: number;
  crossCoupling: CrossCouplingFit;
  iEpsA: number;
  maxFitRelErrPct: number;
  activeAxes: string[];
  collapsedAxes: string[];
  physicsAudit: TempPowerPhysicsAudit;
  rdsTempCurve: RdsOnTempCurve;
  warnings: string[];
}

export interface ModeBPowerEvalResult {
  sigP: number;
  sigN: number;
  pCondH: number;
  pCondL: number;
  pDtH: number;
  pDtL: number;
  pSwH: number;
  pSwL: number;
  pTotH: number;
  pTotL: number;
}

export interface SpiceRomValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  subcktName: string;
  pins: string[];
  hasLimitClamp: boolean;
  hasValidHeatPolarity: boolean;
  hasNoNanOrInf: boolean;
  hasBalancedSubckt: boolean;
  hasNoMultiDimTable: boolean;
  pwlPairsPerLineOk: boolean;
  asyPinCountMatches: boolean;
}

export interface TempPowerSpiceBundle {
  mode: 'mode_a' | 'mode_b';
  subcktName: string;
  pins: string[];
  libFileName: string;
  asyFileName: string;
  cirFileName: string;
  libText: string;
  asyText: string;
  cirText: string;
  validation: SpiceRomValidationResult;
  verificationSummary: {
    pwlEnergyDriftPct: number;
    modelGridMaxRelErrPct: number;
    ltspiceLiveStatus: 'PENDING_LTSPICE_RUN' | 'VERIFIED';
  };
}
