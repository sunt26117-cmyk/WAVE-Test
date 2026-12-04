import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { TabState, WaveformChannel } from '../types/models';
import {
  computeScopeChannelQuickStats,
  convertScopeStatToTargetUnit,
  createScopeFieldBinding,
  evaluateScopeBindingStatus,
  formatQuickMeasHoverTooltip,
  pickScopeStatValue,
  readScopeFieldValue,
  initialScopeReadMode,
  readScopeFieldChoices,
  scopeReadoutModes,
  scopeReadoutRangeLabel,
  shareScopeReadRange,
} from './scopeReadoutHelper';
import { selectFFTChannel, selectXYPair } from './scopeAnalysisViews';
import { createMosfetSwitchingTemplate, createSoaCurveImportTemplate, parseMosfetSwitchingImport, parseSoaCurveImport } from './thermalInputTemplates';
import { computeXYView, getXYViewInput } from './xyViewData';
import { hitTestAnnotation, getTextAnnotationLayout } from './annotationHitTest';
import { dataToScreen, orderChannelsActiveLast, type PlotArea } from '../engine/canvasRenderer';
import { previewCsv, parseFullCsv } from '../parsers/csvParser';
import { evaluateMathExpression } from './mathParser';
import { serializeSession, deserializeSession } from '../engine/session';
import { applyExcelRulesToTargetSession, type ExcelWorkbookSession } from '../parsers/excelParser';
import {
  SHARED_SAMPLE_RATE_PRESETS,
  loadImportPrefs,
  saveImportPrefs,
  shouldTriggerImportEnterConfirm,
} from './importPrefs';
import { pickTopmostModal } from './modalManager';
import { filterCommandItems } from './commandPalette';
import { getFocChartPalette } from '../components/focDyno/chartTheme';

function makeMockChannel(
  id: string,
  name: string,
  unit: string,
  tArr: number[],
  vArr: number[]
): WaveformChannel {
  const t = Float64Array.from(tArr);
  const v = Float32Array.from(vArr);
  const dt = tArr.length > 1 ? (tArr[tArr.length - 1] - tArr[0]) / (tArr.length - 1) : 1e-3;
  return {
    id,
    name,
    unit,
    color: '#0284c7',
    visible: true,
    t,
    v,
    fs: dt > 0 ? 1 / dt : 1000,
    dt,
    isMath: false,
    sourceChannelIds: [],
    vMin: -10,
    vMax: 10,
    voltsPerDiv: 2.5,
    vOffset: 0,
    coupling: 'DC',
    inverted: false,
    metadata: {
      isUniformSampling: true,
      qualityStatus: 'uniform',
      sampleRate: dt > 0 ? 1 / dt : 1000,
      nominalDt: dt,
      medianDt: dt,
      meanDt: dt,
      minDt: dt,
      maxDt: dt,
      jitterRms: 0,
      jitterMax: 0,
      gapCount: 0,
      gapIndices: [],
      originalSampleCount: t.length,
      originalTimeStart: t[0] ?? 0,
      originalTimeEnd: t[t.length - 1] ?? 0,
      droppedSamples: 0,
      invalidSamples: 0,
      signalNanCount: 0,
    },
  };
}

function makeMockTab(channels: WaveformChannel[]): TabState {
  const chMap: Record<string, WaveformChannel> = {};
  const drawOrder: string[] = [];
  for (const ch of channels) {
    chMap[ch.id] = ch;
    drawOrder.push(ch.id);
  }
  const n = channels[0]?.t.length ?? 0;
  return {
    id: 'tab_test',
    fileName: 'test_scope.csv',
    channels: chMap,
    drawOrder,
    activeChannelId: drawOrder[0],
    view: { startIndex: 0, endIndex: Math.max(0, n - 1) },
    plotMode: 'time',
    separateView: false,
    cursors: {
      enabled: false,
      mode: 'off',
      x1: null,
      x2: null,
      y1: null,
      y2: null,
      trackingChannel: drawOrder[0],
    },
    trigger: {
      enabled: false,
      channelId: drawOrder[0],
      level: 0,
      slope: 'rising',
    },
    annotations: [],
    annotationsVisible: true,
    activeTool: 'pan',
    measurementGate: 'entire',
    selectedMeasurements: [],
    customMeasurements: [],
    fftOptions: {
      window: 'hann',
      scale: 'db',
      zeroPadding: 1,
      range: 'entire',
      removeDC: true,
    },
    renderMode: 'vector',
    decimationMode: 'minmax',
    scopeAxisMode: 'auto',
  } as unknown as TabState;
}

test('scopeReadoutHelper computes signed time-weighted average and absAverage accurately', () => {
  // Asymmetric bipolar waveform: -4 A for 0.2 s, +2 A for 0.8 s -> mean = (-0.8 + 1.6)/1.0 = +0.8 A, |mean| = (0.8 + 1.6)/1.0 = 2.4 A
  // Use step-like dense uniform samples (1001 points from 0 to 1.0 s)
  const t: number[] = [];
  const v: number[] = [];
  for (let i = 0; i <= 1000; i++) {
    const ti = i / 1000;
    t.push(ti);
    v.push(ti < 0.2 ? -4 : 2);
  }
  const ch = makeMockChannel('ch_ibus', 'I_bus', 'A', t, v);
  const tab = makeMockTab([ch]);

  const stats = computeScopeChannelQuickStats(tab, 'ch_ibus', 'entire');
  assert.equal(stats.valid, true);
  assert.equal(stats.max, 2);
  assert.equal(stats.min, -4);
  assert.ok(Math.abs((stats.average ?? 0) - 0.8) < 0.02, `expected ~0.8, got ${stats.average}`);
  assert.ok(Math.abs((stats.absAverage ?? 0) - 2.4) < 0.02, `expected ~2.4, got ${stats.absAverage}`);
  assert.equal(pickScopeStatValue(stats, 'average'), stats.average);
  assert.equal(pickScopeStatValue(stats, 'absAverage'), stats.absAverage);
});

test('scopeReadoutHelper preserves negative sign for regen current and supports cursor window validation', () => {
  const t = [0, 0.1, 0.2, 0.3, 0.4, 0.5];
  const v = [-1.5, -1.5, -1.5, -3.5, -3.5, -3.5];
  const ch = makeMockChannel('ch_regen', 'I_regen', 'A', t, v);
  const tab = makeMockTab([ch]);

  // Cursors disabled -> must fail with clear diagnostic
  const disabledRes = computeScopeChannelQuickStats(tab, 'ch_regen', 'cursors');
  assert.equal(disabledRes.valid, false);
  assert.ok(disabledRes.error && disabledRes.error.includes('光标'));

  // Enable X cursors on [0.3, 0.5] -> average = -3.5, absAverage = +3.5
  tab.cursors.enabled = true;
  tab.cursors.mode = 'x';
  tab.cursors.x1 = 0.3;
  tab.cursors.x2 = 0.5;
  const curRes = computeScopeChannelQuickStats(tab, 'ch_regen', 'cursors');
  assert.equal(curRes.valid, true);
  assert.ok(Math.abs((curRes.average ?? 0) - -3.5) < 1e-4);
  assert.ok(Math.abs((curRes.absAverage ?? 0) - 3.5) < 1e-4);

  // Cursor window with no overlap -> fails cleanly
  tab.cursors.x1 = 2.0;
  tab.cursors.x2 = 3.0;
  const noOverlapRes = computeScopeChannelQuickStats(tab, 'ch_regen', 'cursors');
  assert.equal(noOverlapRes.valid, false);
  assert.ok(noOverlapRes.error && noOverlapRes.error.includes('无重叠'));
});

test('convertScopeStatToTargetUnit converts valid units and rejects incompatible units', () => {
  // Voltage
  const mv = convertScopeStatToTargetUnit(13500, 'mV', 'voltage');
  assert.equal(mv.valid, true);
  assert.ok(Math.abs((mv.value ?? 0) - 13.5) < 1e-9);
  const badV = convertScopeStatToTargetUnit(10, 'A', 'voltage');
  assert.equal(badV.valid, false);

  // Current
  const ma = convertScopeStatToTargetUnit(-450, 'mA', 'current');
  assert.equal(ma.valid, true);
  assert.ok(Math.abs((ma.value ?? 0) - -0.45) < 1e-9);
  const badI = convertScopeStatToTargetUnit(12, 'W', 'current');
  assert.equal(badI.valid, false);

  // Speed: rad/s, kRPM, elec Hz (p=4)
  const rads = convertScopeStatToTargetUnit(Math.PI * 20, 'rad/s', 'speed');
  assert.equal(rads.valid, true);
  assert.ok(Math.abs((rads.value ?? 0) - 600) < 1e-6);

  const krpm = convertScopeStatToTargetUnit(1.5, 'kRPM', 'speed');
  assert.equal(krpm.valid, true);
  assert.equal(krpm.value, 1500);

  const hz = convertScopeStatToTargetUnit(100, 'Hz', 'speed', { polePairs: 4 });
  assert.equal(hz.valid, true);
  assert.equal(hz.value, 1500);

  const badSpeed = convertScopeStatToTargetUnit(50, '°C', 'speed');
  assert.equal(badSpeed.valid, false);
});

test('hitTestAnnotation detects point, text, area and prioritizes topmost on overlap', () => {
  const ch = makeMockChannel('ch1', 'Vbus', 'V', [0, 0.25, 0.5, 0.75, 1], [0, 2, 5, 2, 0]);
  const tab = makeMockTab([ch]);
  const plot: PlotArea = { x: 60, y: 20, width: 800, height: 400 };

  tab.annotations = [
    { id: 'ann_area', type: 'area', x: 0.2, y: 8, x2: 0.8, y2: -2, channelId: 'ch1' },
    { id: 'ann_pt', type: 'point', x: 0.5, y: 5, channelId: 'ch1', color: '#0284c7' },
    { id: 'ann_txt', type: 'text', x: 0.5, y: 5, channelId: 'ch1', text: 'Peak' },
  ];

  // Point at (0.5, 5): both area, point, and text overlap here -> topmost (ann_txt) wins
  const centerScreen = dataToScreen({ time: 0.5, voltage: 5 }, tab, 'ch1', plot);
  const hitTop = hitTestAnnotation(tab, plot, centerScreen.x + 14, centerScreen.y - 18);
  assert.equal(hitTop?.id, 'ann_txt');

  // Inside area but away from point/text -> hits area
  const insideArea = dataToScreen({ time: 0.25, voltage: -1 }, tab, 'ch1', plot);
  const hitArea = hitTestAnnotation(tab, plot, insideArea.x, insideArea.y);
  assert.equal(hitArea?.id, 'ann_area');

  // Blank canvas outside all annotations -> null
  const blankPt = dataToScreen({ time: 0.05, voltage: -8 }, tab, 'ch1', plot);
  assert.equal(hitTestAnnotation(tab, plot, blankPt.x, blankPt.y), null);

  // Hidden annotations -> null
  tab.annotationsVisible = false;
  assert.equal(hitTestAnnotation(tab, plot, insideArea.x, insideArea.y), null);
});

test('CSV import honors pre-import edited channel name and unit in both raw and resampled loads', () => {
  const csv = [
    'time,V(n001),I(R1),DutyRaw',
    '0,12.0,500,0.45',
    '0.001,12.1,510,0.46',
    '0.002,11.9,490,0.44',
    '0.003,12.0,505,0.45',
    '0.004,12.05,500,0.45',
  ].join('\n');

  const preview = previewCsv(csv);
  preview.columnMappings[1].channelName = 'Bus_Voltage_Edited';
  preview.columnMappings[1].unit = 'V';
  preview.columnMappings[2].channelName = 'Shunt_Current_Edited';
  preview.columnMappings[2].unit = 'mA';
  preview.columnMappings[3].channelName = 'Duty_Ratio';
  preview.columnMappings[3].unit = '';

  const rawRes = parseFullCsv(csv, {
    delimiter: preview.delimiter,
    hasHeader: preview.hasHeader,
    skipLines: preview.skipLines,
    timeColIndex: preview.timeColIndex,
    timeUnit: preview.timeUnit,
    columnMappings: preview.columnMappings,
    resample: false,
    colors: ['#111', '#222', '#333'],
  });
  const rawChannels = rawRes.drawOrder.map((id) => rawRes.channels[id]);
  assert.equal(rawChannels[0].name, 'Bus_Voltage_Edited');
  assert.equal(rawChannels[0].unit, 'V');
  assert.equal(rawChannels[1].name, 'Shunt_Current_Edited');
  assert.equal(rawChannels[1].unit, 'mA');
  assert.equal(rawChannels[2].name, 'Duty_Ratio');
  assert.equal(rawChannels[2].unit, '');

  const resampRes = parseFullCsv(csv, {
    delimiter: preview.delimiter,
    hasHeader: preview.hasHeader,
    skipLines: preview.skipLines,
    timeColIndex: preview.timeColIndex,
    timeUnit: preview.timeUnit,
    columnMappings: preview.columnMappings,
    resample: true,
    colors: ['#111', '#222', '#333'],
  });
  const resampChannels = resampRes.drawOrder.map((id) => resampRes.channels[id]);
  assert.equal(resampChannels[0].name, 'Bus_Voltage_Edited');
  assert.equal(resampChannels[0].unit, 'V');
  assert.equal(resampChannels[1].name, 'Shunt_Current_Edited');
  assert.equal(resampChannels[1].unit, 'mA');
  assert.equal(resampChannels[2].name, 'Duty_Ratio');
  assert.equal(resampChannels[2].unit, '');
});

test('LTspice long expression file parses and preserves edited name/unit', () => {
  const samplePath = path.resolve('public/assets/aistudio/2us_30mA_HBridge_25A_93e583f1.txt');
  if (!fs.existsSync(samplePath)) return;
  const text = fs.readFileSync(samplePath, 'utf8');
  const preview = previewCsv(text);
  assert.ok(preview.columnMappings.length >= 2);
  const firstCh = preview.columnMappings.find((m) => m.role === 'channel');
  assert.ok(firstCh, 'expected at least one channel column');
  assert.ok(firstCh.header.length > 30, 'expected long LTspice expression header');
  firstCh.channelName = 'U1_Power_Custom';
  firstCh.unit = 'W';

  const parsed = parseFullCsv(text, {
    delimiter: preview.delimiter,
    hasHeader: preview.hasHeader,
    skipLines: preview.skipLines,
    timeColIndex: preview.timeColIndex,
    timeUnit: preview.timeUnit,
    columnMappings: preview.columnMappings,
    resample: false,
    colors: ['#f59e0b', '#0284c7'],
  });
  const ch0 = parsed.channels[parsed.drawOrder[0]];
  assert.equal(ch0.name, 'U1_Power_Custom');
  assert.equal(ch0.unit, 'W');
});

test('getTextAnnotationLayout & hitTestAnnotation support adjustable fontSize, free placement, and callout offsets', () => {
  const ch = makeMockChannel('ch1', 'Vbus', 'V', [0, 0.5, 1], [0, 5, 0]);
  const tab = makeMockTab([ch]);
  const plot: PlotArea = { x: 60, y: 20, width: 800, height: 400 };
  const center = dataToScreen({ time: 0.5, voltage: 2 }, tab, 'ch1', plot);

  // Free placement with custom 24px font size centers box directly around anchor point
  const freeAnn = {
    id: 'ann_free',
    type: 'text' as const,
    x: 0.5,
    y: 2,
    channelId: 'ch1',
    text: 'Free Note',
    fontSize: 24,
    placement: 'free' as const,
  };
  const smallAnn = { ...freeAnn, id: 'ann_small', fontSize: 11 };
  const freeLayout = getTextAnnotationLayout(freeAnn, tab, plot);
  const smallLayout = getTextAnnotationLayout(smallAnn, tab, plot);
  assert.ok(freeLayout && smallLayout);
  assert.equal(freeLayout.placement, 'free');
  assert.equal(freeLayout.fontSize, 24);
  assert.ok(freeLayout.boxWidth > smallLayout.boxWidth);
  assert.ok(freeLayout.boxHeight > smallLayout.boxHeight);
  // Box center aligns closely with anchor point
  assert.ok(Math.abs(freeLayout.boxX + freeLayout.boxWidth / 2 - center.x) < 1);
  assert.ok(Math.abs(freeLayout.boxY + freeLayout.boxHeight / 2 - center.y) < 1);

  tab.annotations = [freeAnn];
  assert.equal(hitTestAnnotation(tab, plot, center.x, center.y)?.id, 'ann_free');
  assert.equal(hitTestAnnotation(tab, plot, freeLayout.boxX + 2, freeLayout.boxY + 2)?.id, 'ann_free');

  // Callout mode with custom dragged offset (labelDx, labelDy) & fontSize clamping
  const calloutAnn = {
    id: 'ann_callout',
    type: 'text' as const,
    x: 0.5,
    y: 2,
    channelId: 'ch1',
    text: 'Callout',
    fontSize: 99, // clamped to 48
    placement: 'callout' as const,
    labelDx: 45,
    labelDy: 30,
  };
  const calloutLayout = getTextAnnotationLayout(calloutAnn, tab, plot);
  assert.ok(calloutLayout);
  assert.equal(calloutLayout.fontSize, 48);
  assert.equal(Math.round(calloutLayout.boxX), Math.round(center.x + 45));
  assert.equal(Math.round(calloutLayout.boxY), Math.round(center.y + 30));

  tab.annotations = [calloutAnn];
  assert.equal(hitTestAnnotation(tab, plot, center.x + 50, center.y + 38)?.id, 'ann_callout');
  assert.equal(hitTestAnnotation(tab, plot, center.x, center.y)?.id, 'ann_callout');
});

test('Item 6: Math converts edited raw unit (mA * V -> W) and .graphx preserves edited channel name/unit', () => {
  const csv = [
    't,colV,colI',
    '0,10,500',
    '0.001,10,500',
    '0.002,10,500',
    '0.003,10,500',
  ].join('\n');
  const preview = previewCsv(csv);
  preview.columnMappings[1].channelName = 'V_bus_custom';
  preview.columnMappings[1].unit = 'V';
  preview.columnMappings[2].channelName = 'I_shunt_mA';
  preview.columnMappings[2].unit = 'mA';

  const parsed = parseFullCsv(csv, {
    delimiter: preview.delimiter,
    hasHeader: preview.hasHeader,
    skipLines: preview.skipLines,
    timeColIndex: preview.timeColIndex,
    timeUnit: preview.timeUnit,
    columnMappings: preview.columnMappings,
    resample: false,
    colors: ['#0284c7', '#f59e0b'],
  });
  const chVId = parsed.drawOrder[0];
  const chIId = parsed.drawOrder[1];
  const mathPower = evaluateMathExpression('CH1 * CH2', parsed.channels, parsed.drawOrder, 'math_pwr', 'P_calc');
  assert.equal(mathPower.unit, 'W');
  assert.ok(Math.abs(mathPower.v[0] - 5) < 1e-4, `expected 10V * 500mA = 5W, got ${mathPower.v[0]}`);

  const tab = makeMockTab([parsed.channels[chVId], parsed.channels[chIId], mathPower]);
  const json = serializeSession([tab], 0);
  const restored = deserializeSession(json);
  const rTab = restored.tabs[0];
  assert.equal(rTab.channels[chVId].name, 'V_bus_custom');
  assert.equal(rTab.channels[chVId].unit, 'V');
  assert.equal(rTab.channels[chIId].name, 'I_shunt_mA');
  assert.equal(rTab.channels[chIId].unit, 'mA');
  assert.equal(rTab.channels['math_pwr'].name, 'P_calc');
  assert.equal(rTab.channels['math_pwr'].unit, 'W');
  assert.ok(Math.abs(rTab.channels['math_pwr'].v[0] - 5) < 1e-4);
});

test('Item 6: applyExcelRulesToTargetSession propagates edited channelName and unit', () => {
  const makeSheet = (name: string, unit: string) => ({
    sheetIndex: 0,
    sheetName: 'Sheet1',
    selected: true,
    hasNumericData: true,
    totalRows: 5,
    totalCols: 2,
    previewRows: [
      ['time', 'Cur'],
      ['0', '100'],
      ['0.001', '200'],
    ],
    previewRowCount: 3,
    headerRow: 0,
    detectedHeaderRow: 0,
    firstDataRow: 1,
    detectedFirstDataRow: 1,
    hasUnitRow: false,
    timeColIndex: 0,
    detectedTimeColIndex: 0,
    timeUnit: 's' as const,
    sampleRateOverrideHz: null,
    columnMappings: [
      { index: 0, colLetter: 'A', header: 'time', channelName: 'time', unit: 's', role: 'time' as const, selected: false, isTextColumn: false },
      { index: 1, colLetter: 'B', header: 'Cur', channelName: name, unit, role: 'channel' as const, selected: true, isTextColumn: false },
    ],
  });

  const sourceSession = {
    id: 's1',
    fileName: 'a.xlsx',
    sheets: [makeSheet('I_bus_edited', 'mA')],
    activeSheetIndex: 0,
    workbook: { Sheets: { Sheet1: {} }, SheetNames: ['Sheet1'] },
  } as unknown as ExcelWorkbookSession;

  const targetSession = {
    id: 's2',
    fileName: 'b.xlsx',
    sheets: [makeSheet('Cur', 'V')],
    activeSheetIndex: 0,
    workbook: { Sheets: { Sheet1: {} }, SheetNames: ['Sheet1'] },
  } as unknown as ExcelWorkbookSession;

  applyExcelRulesToTargetSession(sourceSession, targetSession);
  const tgtCol = targetSession.sheets[0].columnMappings[1];
  assert.equal(tgtCol.channelName, 'I_bus_edited');
  assert.equal(tgtCol.unit, 'mA');
});

test('Item 7: scopeReadoutHelper reports clear cursor/overlap diagnostics and preserves signed vs abs mean', () => {
  const ch = makeMockChannel('ch1', 'I_bus', 'mA', [0, 0.5, 1.0], [-400, -400, -400]);
  const tab = makeMockTab([ch]);

  const missingCursor = computeScopeChannelQuickStats(tab, 'ch1', 'cursors');
  assert.equal(missingCursor.valid, false);
  assert.ok(missingCursor.error && missingCursor.error.includes('光标'));

  tab.cursors = {
    enabled: true,
    mode: 'x',
    x1: 5.0,
    x2: 6.0,
    y1: null,
    y2: null,
    trackingChannel: 'ch1',
  };
  const noOverlap = computeScopeChannelQuickStats(tab, 'ch1', 'cursors');
  assert.equal(noOverlap.valid, false);
  assert.ok(noOverlap.error && noOverlap.error.includes('重叠'));

  const entire = computeScopeChannelQuickStats(tab, 'ch1', 'entire');
  assert.equal(entire.valid, true);
  assert.ok(Math.abs((pickScopeStatValue(entire, 'average') ?? 0) - -400) < 1e-6);
  assert.ok(Math.abs((pickScopeStatValue(entire, 'absAverage') ?? 0) - 400) < 1e-6);
  const convMean = convertScopeStatToTargetUnit(pickScopeStatValue(entire, 'average'), entire.unit, 'current');
  assert.equal(convMean.valid, true);
  assert.ok(Math.abs((convMean.value ?? 0) - -0.4) < 1e-6);
});

test('getTextAnnotationLayout sizes CJK labels wider than equal-length ASCII and defaults to 12px', () => {
  const ch = makeMockChannel('ch1', 'Vbus', 'V', [0, 0.5, 1], [0, 5, 0]);
  const tab = makeMockTab([ch]);
  const plot: PlotArea = { x: 60, y: 20, width: 800, height: 400 };

  const asciiLayout = getTextAnnotationLayout(
    { id: 'ann_ascii', type: 'text', x: 0.5, y: 2, channelId: 'ch1', text: 'Peak', placement: 'free' },
    tab,
    plot
  );
  const cjkLayout = getTextAnnotationLayout(
    { id: 'ann_cjk', type: 'text', x: 0.5, y: 2, channelId: 'ch1', text: '开关尖峰', placement: 'free' },
    tab,
    plot
  );
  assert.ok(asciiLayout && cjkLayout);
  assert.equal(asciiLayout.fontSize, 12);
  assert.equal(cjkLayout.fontSize, 12);
  // 4 full-width CJK chars at 12px must be substantially wider than 4 ASCII chars so SVG export never clips
  assert.ok(
    cjkLayout.boxWidth >= 4 * 12 + cjkLayout.padX * 2,
    `expected CJK boxWidth >= ${4 * 12 + cjkLayout.padX * 2}, got ${cjkLayout.boxWidth}`
  );
  assert.ok(cjkLayout.boxWidth > asciiLayout.boxWidth + 14);
});

test('readScopeFieldValue reads Measure stats, X1/X2/ΔV/ΔT, and Y1/Y2/ΔY cursors with unit conversion', () => {
  // Linear ramp voltage: V(t) = 10 + 10*t from t=0..1s -> V(0.2)=12V, V(0.8)=18V, ΔV=6V, ΔT=0.6s
  const t = [0, 0.2, 0.4, 0.6, 0.8, 1.0];
  const vBus = [10, 12, 14, 16, 18, 20];
  const tempK = [300.15, 310.15, 320.15, 330.15, 340.15, 350.15]; // 27..77 °C
  const fswHz = [20000, 20000, 20000, 20000, 20000, 20000]; // 20 kHz
  const powerMw = [1500, 1500, 1500, 1500, 1500, 1500]; // 1.5 W

  const chV = makeMockChannel('ch_v', 'V_bus', 'V', t, vBus);
  const chT = makeMockChannel('ch_t', 'T_mos', 'K', t, tempK);
  const chF = makeMockChannel('ch_f', 'F_pwm', 'Hz', t, fswHz);
  const chP = makeMockChannel('ch_p', 'P_loss [M]', 'mW', t, powerMw);
  chP.isMath = true;

  const tab = makeMockTab([chV, chT, chF, chP]);
  tab.cursors.enabled = true;
  tab.cursors.mode = 'xy';
  tab.cursors.x1 = 0.2;
  tab.cursors.x2 = 0.8;
  tab.cursors.y1 = 12.5;
  tab.cursors.y2 = 17.5;
  tab.cursors.trackingChannel = 'ch_v';

  // X1 / X2 / ΔV / ΔT
  const rX1 = readScopeFieldValue(tab, { sourceMode: 'cursor_x1', channelId: 'ch_v' }, { kind: 'voltage', targetUnit: 'V' });
  assert.equal(rX1.valid, true);
  assert.ok(Math.abs((rX1.value ?? 0) - 12) < 1e-6);

  const rX2 = readScopeFieldValue(tab, { sourceMode: 'cursor_x2', channelId: 'ch_v' }, { kind: 'voltage', targetUnit: 'V' });
  assert.equal(rX2.valid, true);
  assert.ok(Math.abs((rX2.value ?? 0) - 18) < 1e-6);

  const rDv = readScopeFieldValue(tab, { sourceMode: 'cursor_dv', channelId: 'ch_v' }, { kind: 'voltage', targetUnit: 'V' });
  assert.equal(rDv.valid, true);
  assert.ok(Math.abs((rDv.value ?? 0) - 6) < 1e-6);

  // ΔT in ns (0.6 s = 6e8 ns); test a 500 ns dead-time interval
  tab.cursors.x1 = 0.0;
  tab.cursors.x2 = 5e-7;
  const rDtNs = readScopeFieldValue(tab, { sourceMode: 'cursor_dt', channelId: '' }, { kind: 'duration', targetUnit: 'ns' });
  assert.equal(rDtNs.valid, true);
  assert.ok(Math.abs((rDtNs.value ?? 0) - 500) < 1e-3);

  // Restore X1/X2 for Measure stats
  tab.cursors.x1 = 0.2;
  tab.cursors.x2 = 0.8;

  // Y1 / Y2 / ΔY
  const rY1 = readScopeFieldValue(tab, { sourceMode: 'cursor_y1', channelId: 'ch_v' }, { kind: 'voltage', targetUnit: 'V' });
  assert.equal(rY1.valid, true);
  assert.equal(rY1.value, 12.5);
  const rDy = readScopeFieldValue(tab, { sourceMode: 'cursor_dy', channelId: 'ch_v' }, { kind: 'voltage', targetUnit: 'V' });
  assert.equal(rDy.valid, true);
  assert.equal(rDy.value, 5);

  // Measure stats (vpp & rms on X1-X2 window: V goes 12..18 -> vpp = 6)
  const rVpp = readScopeFieldValue(
    tab,
    { sourceMode: 'stat_cursors', channelId: 'ch_v', statMetric: 'vpp' },
    { kind: 'voltage', targetUnit: 'V' }
  );
  assert.equal(rVpp.valid, true);
  assert.ok(Math.abs((rVpp.value ?? 0) - 6) < 1e-6);

  const rRms = readScopeFieldValue(
    tab,
    { sourceMode: 'stat_entire', channelId: 'ch_v', statMetric: 'rms' },
    { kind: 'voltage', targetUnit: 'V' }
  );
  assert.equal(rRms.valid, true);
  assert.ok((rRms.value ?? 0) > 15 && (rRms.value ?? 0) < 16);

  // Unit conversions: K -> °C, Hz -> kHz, mW (Math channel) -> W, incompatible unit rejected
  const rTemp = readScopeFieldValue(
    tab,
    { sourceMode: 'cursor_x1', channelId: 'ch_t' },
    { kind: 'temperature', targetUnit: '°C', precision: 2 }
  );
  assert.equal(rTemp.valid, true);
  assert.ok(Math.abs((rTemp.value ?? 0) - 37) < 1e-2, `expected 37 °C, got ${rTemp.value}`);

  const rFreq = readScopeFieldValue(
    tab,
    { sourceMode: 'stat_entire', channelId: 'ch_f', statMetric: 'average' },
    { kind: 'frequency', targetUnit: 'kHz' }
  );
  assert.equal(rFreq.valid, true);
  assert.equal(rFreq.value, 20);

  const rPwr = readScopeFieldValue(
    tab,
    { sourceMode: 'stat_entire', channelId: 'ch_p', statMetric: 'average' },
    { kind: 'power', targetUnit: 'W' }
  );
  assert.equal(rPwr.valid, true);
  assert.ok(Math.abs((rPwr.value ?? 0) - 1.5) < 1e-6);

  const rBad = readScopeFieldValue(
    tab,
    { sourceMode: 'stat_entire', channelId: 'ch_v', statMetric: 'average' },
    { kind: 'temperature', targetUnit: '°C' }
  );
  assert.equal(rBad.valid, false);
});

test('Frozen Scope binding detects cursor drift without auto-overwriting and clears stale state on manual sync', () => {
  const t = [0, 0.25, 0.5, 0.75, 1.0];
  const chV = makeMockChannel('ch_v', 'V_bus', 'V', t, [12, 13, 14, 15, 16]);
  const chI = makeMockChannel('ch_i', 'I_bus', 'A', t, [1, 2, 3, 4, 5]);
  const tab = makeMockTab([chV, chI]);
  tab.cursors.enabled = true;
  tab.cursors.mode = 'x';
  tab.cursors.x1 = 0.25;
  tab.cursors.x2 = 0.75;

  // Step 1: Capture Input A (V_bus) at X1 = 0.25s -> 13 V
  const qA = { sourceMode: 'cursor_x1' as const, channelId: 'ch_v' };
  const targetA = { kind: 'voltage' as const, targetUnit: 'V' };
  const resA1 = readScopeFieldValue(tab, qA, targetA);
  const bindA = createScopeFieldBinding('tab2.rev.vMeas', qA, targetA, resA1);
  assert.ok(bindA);
  assert.equal(bindA.capturedValue, 13);
  assert.equal(evaluateScopeBindingStatus(bindA, tab).state, 'synced');

  // Step 2: Move X1 to 0.75s to capture Input B (I_bus = 4 A)
  tab.cursors.x1 = 0.75;
  const qB = { sourceMode: 'cursor_x1' as const, channelId: 'ch_i' };
  const targetB = { kind: 'current' as const, targetUnit: 'A' };
  const resB = readScopeFieldValue(tab, qB, targetB);
  const bindB = createScopeFieldBinding('tab2.rev.iBus', qB, targetB, resB);
  assert.ok(bindB);
  assert.equal(bindB.capturedValue, 4);
  assert.equal(evaluateScopeBindingStatus(bindB, tab).state, 'synced');

  // Input A MUST stay frozen at 13 V, and evaluate as 'stale' showing old (13) -> new (15)
  const evalADrift = evaluateScopeBindingStatus(bindA, tab);
  assert.equal(bindA.capturedValue, 13);
  assert.equal(evalADrift.state, 'stale');
  assert.equal(evalADrift.valueChanged, true);
  assert.equal(evalADrift.currentResult.value, 15);
  assert.ok(evalADrift.tooltip.includes('13') && evalADrift.tooltip.includes('15'));

  // Step 3: User clicks manual refresh (↻) on Input A -> updates snapshot to 15 V & clears stale warning
  const bindARefreshed = createScopeFieldBinding('tab2.rev.vMeas', bindA.query, bindA.target, evalADrift.currentResult);
  assert.ok(bindARefreshed);
  assert.equal(bindARefreshed.capturedValue, 15);
  assert.equal(evaluateScopeBindingStatus(bindARefreshed, tab).state, 'synced');

  // Step 4: Turn off cursors -> binding becomes 'invalid' without losing capturedValue
  tab.cursors.enabled = false;
  tab.cursors.mode = 'off';
  const evalAInvalid = evaluateScopeBindingStatus(bindARefreshed, tab);
  assert.equal(evalAInvalid.state, 'invalid');
  assert.equal(bindARefreshed.capturedValue, 15);
});

test('Quick-measure picker formats metric name, exact value, unit conversion, and action hint for hover tooltip', () => {
  const t = [0, 0.25, 0.5, 0.75, 1.0];
  const vMv = [12000, 15000, 18000, 21000, 24000]; // 12V..24V in mV
  const chV = makeMockChannel('ch_vmv', 'V_bus_mV', 'mV', t, vMv);
  const tab = makeMockTab([chV]);

  const stats = computeScopeChannelQuickStats(tab, 'ch_vmv', 'entire');
  assert.equal(stats.valid, true);
  assert.equal(pickScopeStatValue(stats, 'min'), 12000);
  assert.equal(pickScopeStatValue(stats, 'max'), 24000);
  assert.ok(Math.abs((pickScopeStatValue(stats, 'average') ?? 0) - 18000) < 1e-6);
  assert.ok(Math.abs((pickScopeStatValue(stats, 'absAverage') ?? 0) - 18000) < 1e-6);

  const convMin = convertScopeStatToTargetUnit(pickScopeStatValue(stats, 'min'), stats.unit, 'voltage');
  assert.equal(convMin.valid, true);
  assert.equal(convMin.value, 12);

  const tipMin = formatQuickMeasHoverTooltip({
    metric: 'min',
    rawValue: pickScopeStatValue(stats, 'min'),
    unit: stats.unit,
    channelName: stats.channelName,
    gateLabel: '整段记录',
    convertedText: `${convMin.value?.toFixed(4)} V`,
    actionHint: '点击重选快速测量值',
  });
  assert.ok(tipMin.includes('已选：最小 ='));
  assert.ok(tipMin.includes('12.0000 V'));
  assert.ok(tipMin.includes('V_bus_mV'));
  assert.ok(tipMin.includes('整段记录'));
  assert.ok(tipMin.includes('点击重选快速测量值'));

  const tipMax = formatQuickMeasHoverTooltip({
    metric: 'max',
    rawValue: 24,
    unit: 'V',
    channelName: 'V_bus',
    gateLabel: '游标区间 X1–X2',
  });
  assert.ok(tipMax.includes('已选：最大 ='));
  assert.ok(tipMax.includes('24'));
  assert.ok(tipMax.includes('游标区间 X1–X2'));

  const tipAbs = formatQuickMeasHoverTooltip({
    metric: 'absAverage',
    rawValue: 4.5,
    unit: 'A',
    channelName: 'I_bus',
    gateLabel: '整段记录',
    actionHint: '点击重选或恢复逐点积分',
  });
  assert.ok(tipAbs.includes('均值 |x|'));
  assert.ok(tipAbs.includes('4.5'));
  assert.ok(tipAbs.includes('恢复逐点积分'));
});




test('readout cards use the selected gate and preserve signed statistics in a frozen snapshot', () => {
  const ch = makeMockChannel('I', 'Ibus', 'mA', [0, 1, 2, 3], [0, -1000, -2000, -3000]);
  const tab = makeMockTab([ch]);
  Object.assign(tab.cursors, { enabled: true, mode: 'x', x1: 1, x2: 2 });
  assert.equal(initialScopeReadMode(tab, 'current'), 'stat_cursors');
  assert.equal(initialScopeReadMode(tab, 'current', 'entire'), 'stat_entire');
  const target = { kind: 'current' as const };
  const cards = readScopeFieldChoices(tab, { sourceMode: 'stat_cursors', channelId: ch.id }, target);
  assert.deepEqual(cards.slice(0, 4).map(card => card.result.value), [-1.5, -1, -2, 1.5]);
  assert.equal(shareScopeReadRange(cards.map(card => card.result.timeRange)), true);
  assert.equal(shareScopeReadRange([cards[0].result.timeRange, [0, 2]]), false);
  const snapshot = createScopeFieldBinding('ib', cards[0].query, target, cards[0].result);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.capturedTimeRange, [1, 2]);
  assert.equal(evaluateScopeBindingStatus(snapshot, { ...tab, id: 'another-file' }).state, 'invalid');
});

test('Y cursor readout keeps the reference channel unit when a different channel is supplied', () => {
  const voltage = makeMockChannel('V', 'Vbus', 'V', [0, 1], [0, 12]);
  const current = makeMockChannel('I', 'Ibus', 'A', [0, 1], [0, 1]);
  const tab = makeMockTab([voltage, current]);
  Object.assign(tab.cursors, { enabled: true, mode: 'y', y1: 12 });
  assert.equal(readScopeFieldValue(tab, { sourceMode: 'cursor_y1', channelId: current.id }, { kind: 'current' }).valid, false);
  assert.equal(readScopeFieldValue(tab, { sourceMode: 'cursor_y1', channelId: voltage.id }, { kind: 'voltage' }).value, 12);
});

test('scope picker offers time cursor entries only for duration inputs', () => {
  const voltage = scopeReadoutModes('voltage');
  assert.deepEqual(voltage, ['stat_entire', 'stat_view', 'stat_cursors', 'cursor_y1', 'cursor_y2', 'cursor_dy']);
  assert.equal(scopeReadoutRangeLabel('stat_cursors', 'voltage'), '光标区间');
  assert.deepEqual(scopeReadoutModes('duration'), ['stat_entire', 'stat_view', 'stat_cursors', 'cursor_dt']);
  assert.equal(scopeReadoutRangeLabel('stat_cursors', 'duration'), 'X1–X2');
});

test('four FFT channels and both XY pairs keep their own settings after saving a session', () => {
  const tab = makeMockTab(Array.from({ length: 4 }, (_, i) =>
    makeMockChannel('ch' + i, 'Channel ' + i, 'V', [0, 1, 2, 3], [0, 1, 0, -1])));
  tab.selectedFftChannelId = 'ch0';
  tab.fftOptions.window = 'hamming';
  tab.view.fMin = 0.1;
  tab.view.fMax = 0.4;
  tab.fftSpan = 'custom';
  selectFFTChannel(tab, 'ch2');
  assert.equal(tab.fftOptions.window, 'hann');
  assert.equal(tab.view.fMin, undefined);
  tab.fftOptions.window = 'rectangular';
  tab.fftOptions.range = 'entire';
  tab.xyConfig = { xChannelId: 'ch1', yChannelId: 'ch0', range: 'entire' };
  selectXYPair(tab, 1);
  assert.deepEqual(tab.xyConfig, { xChannelId: 'ch2', yChannelId: 'ch3', range: 'view' });
  tab.xyConfig.range = 'cursors';

  const [saved] = deserializeSession(serializeSession([tab], 0)).tabs;
  assert.equal(saved.selectedFftChannelId, 'ch2');
  assert.equal(saved.fftOptions.window, 'rectangular');
  selectFFTChannel(saved, 'ch0');
  assert.equal(saved.fftOptions.window, 'hamming');
  assert.equal(saved.view.fMin, 0.1);
  assert.equal(saved.view.fMax, 0.4);
  assert.equal(saved.fftSpan, 'custom');
  selectFFTChannel(saved, 'ch2');
  assert.equal(saved.fftOptions.range, 'entire');

  assert.equal(saved.xyPair, 1);
  assert.equal(saved.xyConfig?.range, 'cursors');
  selectXYPair(saved, 0);
  assert.deepEqual(saved.xyConfig, { xChannelId: 'ch1', yChannelId: 'ch0', range: 'entire' });
  selectXYPair(saved, 1);
  assert.equal(saved.xyConfig?.range, 'cursors');
});

test('SOA JSON validates coverage and duplicates for all pulse durations before applying a device', () => {
  const template = createSoaCurveImportTemplate();
  const curves = Object.fromEntries(Object.keys(template.curves).map(key => [
    key, [{ vdsV: 60, idA: 12 }, { vdsV: 1, idA: 80 }],
  ]));
  const doc = { ...template, name: 'Test device', vdsMaxRatedV: 60, curves };
  assert.deepEqual(parseSoaCurveImport(JSON.stringify(doc)).curves['1ms'], [
    { vds: 1, id: 80 }, { vds: 60, id: 12 },
  ]);
  doc.curves['10us'] = [{ vdsV: 1, idA: 30 }, { vdsV: 1, idA: 5 }];
  assert.throws(() => parseSoaCurveImport(JSON.stringify(doc)), /10us.*重复/);
  doc.curves['10us'][1].vdsV = 55;
  assert.throws(() => parseSoaCurveImport(JSON.stringify(doc)), /10us.*低于声明/);
});

test('switching parameter JSON preserves physical units, clears optional values and rejects invalid fields', () => {
  const template = createMosfetSwitchingTemplate();
  const doc = { ...template, parameters: { fswKhz: 24, tDeadNs: 0, vgsOnV: 10, qrrNc: null, eswIncludesQrr: true } };
  assert.deepEqual(parseMosfetSwitchingImport(JSON.stringify(doc)), [
    { id: 'focFswKhzInput', value: 24 },
    { id: 'focTdeadNsInput', value: 0 },
    { id: 'focRdsOperatingVgsInput', value: 10 },
    { id: 'focQrrInput', value: null },
    { id: 'focEonIncludesQrrChk', value: true },
  ]);
  doc.parameters.vgsOnV = 31;
  assert.throws(() => parseMosfetSwitchingImport(JSON.stringify(doc)), /vgsOnV/);
});

test('XY view trims drawing points while keeping the full measurement sample count', () => {
  const times = Array.from({ length: 12001 }, (_, i) => i / 10000);
  const x = makeMockChannel('x', 'x', 'A', times, times.map(t => Math.sin(t * 20)));
  const y = makeMockChannel('y', 'y', 'A', times, times.map(t => Math.cos(t * 20)));
  const tab = makeMockTab([x, y]);
  tab.xyConfig = { xChannelId: 'x', yChannelId: 'y', range: 'entire' };
  const input = getXYViewInput(tab);
  assert.equal(typeof input, 'object');
  if (typeof input === 'string') assert.fail(input);
  const result = computeXYView(input);
  assert.equal(result.metrics.sampleCount, times.length);
  assert.equal(result.time[0], times[0]);
  assert.equal(result.time.at(-1), times.at(-1));
  assert.ok(result.time.length <= 8001);
  tab.xyConfig.range = 'cursors';
  assert.match(String(getXYViewInput(tab)), /光标区间/);
});

test('orderChannelsActiveLast moves active channel to top render layer without mutating source order', () => {
  const chs = [{ id: 'ch1' }, { id: 'ch2' }, { id: 'ch3' }];
  const reordered = orderChannelsActiveLast(chs, 'ch1');
  assert.deepEqual(reordered.map((c) => c.id), ['ch2', 'ch3', 'ch1']);
  assert.deepEqual(chs.map((c) => c.id), ['ch1', 'ch2', 'ch3']); // source unchanged

  const alreadyLast = orderChannelsActiveLast(chs, 'ch3');
  assert.deepEqual(alreadyLast.map((c) => c.id), ['ch1', 'ch2', 'ch3']);

  const unknown = orderChannelsActiveLast(chs, 'ch_missing');
  assert.deepEqual(unknown.map((c) => c.id), ['ch1', 'ch2', 'ch3']);

  const customGetter = orderChannelsActiveLast(
    [{ channelId: 'a' }, { channelId: 'b' }, { channelId: 'c' }],
    'b',
    (item) => item.channelId
  );
  assert.deepEqual(customGetter.map((x) => x.channelId), ['a', 'c', 'b']);
});

test('importPrefs persists remembered wizard settings and Enter guard avoids interfering with inputs', () => {
  assert.ok(SHARED_SAMPLE_RATE_PRESETS.length >= 9);

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  assert.deepEqual(loadImportPrefs(storage), { remember: false });

  saveImportPrefs(
    {
      remember: true,
      timeUnit: 'ms',
      sampleRateOverrideHz: 1e6,
      disposition: 'merge',
      mergeTimeMode: 'align-start',
    },
    storage
  );
  const loaded = loadImportPrefs(storage);
  assert.equal(loaded.remember, true);
  assert.equal(loaded.timeUnit, 'ms');
  assert.equal(loaded.sampleRateOverrideHz, 1e6);
  assert.equal(loaded.disposition, 'merge');
  assert.equal(loaded.mergeTimeMode, 'align-start');

  saveImportPrefs({ remember: false }, storage);
  assert.deepEqual(loadImportPrefs(storage), { remember: false });

  // Enter quick-confirm guard
  assert.equal(shouldTriggerImportEnterConfirm({ key: 'Enter', target: { tagName: 'DIV' } }), true);
  assert.equal(shouldTriggerImportEnterConfirm({ key: 'Enter', target: { tagName: 'INPUT' } }), false);
  assert.equal(shouldTriggerImportEnterConfirm({ key: 'Enter', target: { tagName: 'SELECT' } }), false);
  assert.equal(shouldTriggerImportEnterConfirm({ key: 'Enter', target: { tagName: 'BUTTON' } }), false);
  assert.equal(shouldTriggerImportEnterConfirm({ key: 'Enter', ctrlKey: true, target: { tagName: 'INPUT' } }), true);
  assert.equal(shouldTriggerImportEnterConfirm({ key: 'Enter', isComposing: true, target: { tagName: 'DIV' } }), false);
});

test('pickTopmostModal, filterCommandItems, and getFocChartPalette work deterministically', () => {
  const top = pickTopmostModal([
    { id: 'm1', zIndex: 60, domOrder: 1 },
    { id: 'm2', zIndex: 75, domOrder: 0 },
    { id: 'm3', zIndex: 75, domOrder: 2 },
  ]);
  assert.equal(top?.id, 'm3');
  assert.equal(pickTopmostModal([]), null);

  const items = [
    { group: '分析工具', label: '6-MOS 热仿真与结温工作台', keywords: 'thermal mos tj' },
    { group: '视图与游标', label: '切换至 FFT 频谱视图', keywords: 'fft spectrum' },
    { group: '工作区与主题', label: '主题：精密深灰 (Obsidian)', keywords: 'theme dark obsidian' },
  ];
  assert.equal(filterCommandItems(items, '').length, 3);
  assert.equal(filterCommandItems(items, '热仿真 mos').length, 1);
  assert.equal(filterCommandItems(items, 'fft')[0].label, '切换至 FFT 频谱视图');
  assert.equal(filterCommandItems(items, 'nonexistent').length, 0);

  const pDay = getFocChartPalette('daylight');
  const pObs = getFocChartPalette('obsidian');
  const pMid = getFocChartPalette('midnight');
  assert.equal(pDay.isLight, true);
  assert.equal(pObs.isLight, false);
  assert.equal(pMid.isLight, false);
  assert.notEqual(pDay.primary, pObs.primary);
  assert.notEqual(pObs.primary, pMid.primary);
  assert.notEqual(pDay.hoverOutline, pObs.hoverOutline);
});

test('scopeReadoutHelper measures PWM frequency (kHz), duty cycle (%) from voltage PWM & ratio traces, and dead-time (µs)', () => {
  // 20 kHz (T = 50 µs), 70% duty cycle, 10 cycles @ 100 samples/cycle
  const period = 50e-6;
  const cycles = 10;
  const spc = 100;
  const total = cycles * spc;
  const t: number[] = [];
  const vPwm: number[] = [];
  const vDutyRatio: number[] = [];
  for (let i = 0; i <= total; i++) {
    const time = (i / spc) * period;
    const phase = (i % spc) / spc;
    t.push(time);
    vPwm.push(phase < 0.7 ? 12 : 0);
    vDutyRatio.push(0.65);
  }

  const chPwm = makeMockChannel('ch_pwm', 'Vgs_A', 'V', t, vPwm);
  const chDutyPu = makeMockChannel('ch_duty', 'Duty_B', 'pu', t, vDutyRatio);
  const tab = makeMockTab([chPwm, chDutyPu]);
  Object.assign(tab.cursors, { enabled: true, mode: 'x', x1: 10e-6, x2: 10.45e-6 });

  // Frequency readout from a V PWM trace -> 20 kHz on first card
  const freqChoices = readScopeFieldChoices(
    tab,
    { sourceMode: 'stat_entire', channelId: chPwm.id },
    { kind: 'frequency', targetUnit: 'kHz', precision: 2 }
  );
  assert.equal(freqChoices[0].query.statMetric, 'frequency');
  assert.equal(freqChoices[0].result.valid, true);
  assert.ok(Math.abs((freqChoices[0].result.value ?? 0) - 20) < 0.25, `expected ~20 kHz, got ${freqChoices[0].result.value}`);

  // Duty cycle readout from a V PWM trace -> 70% on first card
  const dutyChoices = readScopeFieldChoices(
    tab,
    { sourceMode: 'stat_entire', channelId: chPwm.id },
    { kind: 'duty', targetUnit: '%', precision: 2 }
  );
  assert.equal(dutyChoices[0].query.statMetric, 'dutyCycle');
  assert.equal(dutyChoices[0].result.valid, true);
  assert.ok(Math.abs((dutyChoices[0].result.value ?? 0) - 70) < 1.5, `expected ~70%, got ${dutyChoices[0].result.value}`);

  // Duty cycle readout from a pu ratio trace -> 65% via average
  const dutyPuRes = readScopeFieldValue(
    tab,
    { sourceMode: 'stat_entire', channelId: chDutyPu.id, statMetric: 'average' },
    { kind: 'duty', targetUnit: '%', precision: 2 }
  );
  assert.equal(dutyPuRes.valid, true);
  assert.equal(dutyPuRes.value, 65);

  // Dead-time duration readout from X1-X2 cursors -> 0.45 µs
  const deadRes = readScopeFieldValue(
    tab,
    { sourceMode: 'cursor_dt', channelId: '' },
    { kind: 'duration', targetUnit: 'µs', precision: 3 }
  );
  assert.equal(deadRes.valid, true);
  assert.equal(deadRes.value, 0.45);
});


