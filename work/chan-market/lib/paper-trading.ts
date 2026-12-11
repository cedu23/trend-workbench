import { analyze } from './chan.ts';
import { buildForecast } from './forecast.ts';
import type { ReadyForecastSide } from './forecast-types';
import {
  freezeValidationForecast, simulateFrozenForecast, validationClosedBars,
  type ForecastValidationCosts, type ForecastValidationOutcome, type FrozenForecastObservation,
} from './forecast-validation.ts';
import { deriveHigherFromPrimary } from './higher-from-primary.ts';
import type { Interval, Market, MarketData } from './market-types';
import { candleAvailableAt, higherInterval } from './timeframe-context.ts';

/**
 * Simulated account. It never talks to an exchange. Fills reuse
 * simulateFrozenForecast: next-bar open after confirmation, adverse slippage,
 * frozen stop or target2. When that check refuses a same-bar stop/target
 * (no return credited), the account still has to flatten, so it books the
 * stop with the same adverse slippage — the conservative side of the ambiguity.
 */
export const PAPER_TRADING_VERSION = 1 as const;
export const PAPER_CURRENCY = 'USDT' as const;
export const DEFAULT_FEE_BPS = 5;
export const DEFAULT_SLIPPAGE_BPS = 3;
export const DEFAULT_STARTING_BALANCE = 10_000;
export const DEFAULT_RISK_FRACTION = 0.01;
export const MAX_PAPER_TRACKS = 12;
export const MAX_PUBLISH_BARS = 40;

const SEP = '\u001f';
const WAITING = new Set(['untriggered', 'no-next-bar']);
const INTERVALS: readonly Interval[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];

export type PaperExitReason = 'stop' | 'gap-stop' | 'target2' | 'ambiguous-stop' | 'restricted-flat' | 'data-gap-stop' | 'history-window';
export type PaperEventCode =
  | 'opened' | 'closed-stop' | 'closed-gap-stop' | 'closed-target' | 'ambiguous-stop'
  | 'restricted-flat' | 'data-gap-stop' | 'history-window' | 'skipped-entry' | 'insufficient-cash'
  | 'overlap' | 'ineligible-short' | 'expired' | 'invalidated' | 'missed' | 'ambiguous-confirmation' | 'reset';

export interface PaperSettings {
  startingBalance: number;
  feeBps: number;
  slippageBps: number;
  riskFraction: number;
  enabled: boolean;
  keepProcessAlive: boolean;
  interval: Interval;
}
export interface PaperTrack {
  id: string; market: Market; symbol: string; name: string; exchange: string; currency: string;
}
export interface PaperProgress { armed: boolean; scannedThroughTime: number }
export interface PaperPosition {
  id: string; trackKey: string; instrumentKey: string;
  market: Market; symbol: string; interval: Interval; name: string;
  side: 'long' | 'short'; quantity: number; entryPrice: number; entryAt: number;
  stop: number; target: number; zoneLow: number; zoneHigh: number;
  reserved: number; entryFee: number;
}
export interface PaperTrade {
  id: string; market: Market; symbol: string; interval: Interval; name: string;
  side: 'long' | 'short'; quantity: number;
  entryPrice: number; exitPrice: number; entryAt: number; exitAt: number;
  fees: number; pnl: number; rMultiple: number | null;
  exitReason: PaperExitReason; validationStatus: string; ambiguous: boolean;
}
export interface PaperSignal {
  id: string; trackKey: string; instrumentKey: string; publishedBarTime: number;
  source: string; adjustment: string; name: string;
  market: Market; symbol: string; interval: Interval;
  observation: FrozenForecastObservation;
  appliedKey: string; terminal: boolean;
}
export interface PaperEvent { at: number; code: PaperEventCode; symbol: string; side?: 'long' | 'short'; price?: number; pnl?: number }
export interface PaperStats { closed: number; wins: number; losses: number; totalPnl: number; totalFees: number }
export interface PaperAccountState {
  version: 1; currency: typeof PAPER_CURRENCY;
  settings: PaperSettings; tracks: PaperTrack[];
  cash: number; positions: PaperPosition[]; trades: PaperTrade[];
  signals: PaperSignal[]; seenIds: string[];
  progress: Record<string, PaperProgress>;
  marks: Record<string, number>;
  equityCurve: { t: number; equity: number }[];
  events: PaperEvent[]; stats: PaperStats;
  errors: Record<string, string>; updatedAt: string;
}
export interface PaperInstrument {
  market: Market; symbol: string; interval: Interval; name: string; source: string; adjustment: string;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const clone = <T>(value: T): T => structuredClone(value);
export const paperTrackKey = (market: string, symbol: string, interval: string) => [market, symbol, interval].join(SEP);
export const paperInstrumentKey = (market: string, symbol: string) => [market, symbol].join(SEP);

function costsOf(settings: PaperSettings): ForecastValidationCosts {
  return { feeBps: settings.feeBps, slippageBps: settings.slippageBps };
}
function clampBps(value: number, fallback: number) {
  return finite(value) && value >= 0 && value < 1000 ? value : fallback;
}
export function normalizePaperSettings(partial?: Partial<PaperSettings>): PaperSettings {
  const interval = partial?.interval && INTERVALS.includes(partial.interval) ? partial.interval : '1h';
  const starting = finite(partial?.startingBalance) ? Math.min(1e12, Math.max(0.01, partial.startingBalance)) : DEFAULT_STARTING_BALANCE;
  const risk = finite(partial?.riskFraction) ? Math.min(0.05, Math.max(0.001, partial.riskFraction)) : DEFAULT_RISK_FRACTION;
  return {
    startingBalance: starting,
    feeBps: clampBps(partial?.feeBps ?? DEFAULT_FEE_BPS, DEFAULT_FEE_BPS),
    slippageBps: clampBps(partial?.slippageBps ?? DEFAULT_SLIPPAGE_BPS, DEFAULT_SLIPPAGE_BPS),
    riskFraction: risk,
    enabled: partial?.enabled !== false,
    keepProcessAlive: partial?.keepProcessAlive === true,
    interval,
  };
}
function emptyStats(): PaperStats { return { closed: 0, wins: 0, losses: 0, totalPnl: 0, totalFees: 0 }; }

export function paperEquity(state: PaperAccountState): number {
  let equity = state.cash;
  for (const position of state.positions) {
    const mark = state.marks[position.instrumentKey] ?? position.entryPrice;
    equity += position.side === 'long'
      ? position.quantity * mark
      : position.reserved + position.quantity * (position.entryPrice - mark);
  }
  return equity;
}
function pushEquity(state: PaperAccountState, time: number) {
  const equity = paperEquity(state);
  const last = state.equityCurve.at(-1);
  if (last && Math.abs(last.equity - equity) < 1e-8 && (last.t === time || state.positions.length === 0)) return;
  state.equityCurve.push({ t: time, equity });
  if (state.equityCurve.length > 2000) state.equityCurve.splice(0, state.equityCurve.length - 2000);
}
function pushEvent(state: PaperAccountState, event: PaperEvent) {
  state.events.unshift(event);
  if (state.events.length > 80) state.events.length = 80;
}
function stamp(state: PaperAccountState, now: number) {
  state.updatedAt = new Date(now).toISOString();
}

export function createPaperAccount(partial?: Partial<PaperSettings>, now = Date.now()): PaperAccountState {
  const settings = normalizePaperSettings(partial);
  const time = Math.floor(now / 1000);
  return {
    version: PAPER_TRADING_VERSION, currency: PAPER_CURRENCY, settings,
    tracks: [], cash: settings.startingBalance, positions: [], trades: [],
    signals: [], seenIds: [], progress: {}, marks: {},
    equityCurve: [{ t: time, equity: settings.startingBalance }],
    events: [], stats: emptyStats(), errors: {}, updatedAt: new Date(now).toISOString(),
  };
}

export function resetPaperAccount(state: PaperAccountState, startingBalance?: number, now = Date.now()): PaperAccountState {
  const settings = normalizePaperSettings({ ...state.settings, ...(startingBalance !== undefined ? { startingBalance } : {}) });
  const fresh = createPaperAccount(settings, now);
  fresh.tracks = state.tracks.map(track => ({ ...track }));
  pushEvent(fresh, { at: Math.floor(now / 1000), code: 'reset', symbol: '' });
  return fresh;
}

export function updatePaperSettings(state: PaperAccountState, patch: Partial<Pick<PaperSettings, 'startingBalance' | 'riskFraction' | 'enabled' | 'keepProcessAlive'>>, now = Date.now()): PaperAccountState {
  const next = clone(state);
  const settings = normalizePaperSettings({ ...next.settings, ...patch });
  const flat = next.positions.length === 0 && next.trades.length === 0 && next.stats.closed === 0;
  if (flat && settings.startingBalance !== next.settings.startingBalance) {
    next.cash = settings.startingBalance;
    next.equityCurve = [{ t: Math.floor(now / 1000), equity: settings.startingBalance }];
  }
  next.settings = settings;
  stamp(next, now);
  return next;
}

export function setPaperTracks(state: PaperAccountState, tracks: PaperTrack[], interval?: Interval, now = Date.now()): PaperAccountState {
  const next = clone(state);
  if (interval && INTERVALS.includes(interval)) next.settings.interval = interval;
  const accepted: PaperTrack[] = [];
  const seen = new Set<string>();
  for (const track of tracks) {
    if (!track || !['crypto', 'us', 'cn', 'commodity'].includes(track.market)) continue;
    if (typeof track.symbol !== 'string' || !/^[A-Za-z0-9._=\-]{1,32}$/.test(track.symbol)) continue;
    const key = paperInstrumentKey(track.market, track.symbol);
    if (seen.has(key)) continue;
    seen.add(key);
    accepted.push({
      id: typeof track.id === 'string' && track.id ? track.id.slice(0, 80) : key,
      market: track.market, symbol: track.symbol,
      name: typeof track.name === 'string' ? track.name.slice(0, 80) : track.symbol,
      exchange: typeof track.exchange === 'string' ? track.exchange.slice(0, 40) : '',
      currency: typeof track.currency === 'string' ? track.currency.slice(0, 12) : '',
    });
    if (accepted.length >= MAX_PAPER_TRACKS) break;
  }
  const watched = new Set(accepted.map(track => paperTrackKey(track.market, track.symbol, next.settings.interval)));
  const open = new Set(next.positions.map(position => position.id));
  for (const signal of next.signals) {
    if (open.has(signal.id)) continue;
    if (!watched.has(signal.trackKey)) signal.terminal = true;
  }
  next.tracks = accepted;
  stamp(next, now);
  return next;
}

export function followFrozenForecast(state: PaperAccountState, instrument: PaperInstrument, observation: FrozenForecastObservation, publishedBarTime: number, now = Date.now()): PaperAccountState {
  if (state.seenIds.includes(observation.id) || !Number.isFinite(publishedBarTime)) return state;
  const next = clone(state);
  next.seenIds.push(observation.id);
  if (next.seenIds.length > 4000) next.seenIds.splice(0, next.seenIds.length - 4000);
  next.signals.push({
    id: observation.id,
    trackKey: paperTrackKey(instrument.market, instrument.symbol, instrument.interval),
    instrumentKey: paperInstrumentKey(instrument.market, instrument.symbol),
    publishedBarTime, source: instrument.source, adjustment: instrument.adjustment, name: instrument.name,
    market: instrument.market, symbol: instrument.symbol, interval: instrument.interval,
    observation: clone(observation), appliedKey: '', terminal: false,
  });
  stamp(next, now);
  return next;
}

function outcomeKey(outcome: ForecastValidationOutcome) {
  return [outcome.status, outcome.entryAt ?? '', outcome.exitAt ?? '', outcome.exitReason ?? '', outcome.entryPrice ?? '', outcome.exitPrice ?? ''].join('|');
}
function skipCode(status: string): PaperEventCode | null {
  if (status === 'skipped-entry') return 'skipped-entry';
  if (status === 'ineligible-short') return 'ineligible-short';
  if (status === 'expired') return 'expired';
  if (status === 'invalidated-before-entry') return 'invalidated';
  if (status === 'missed-condition') return 'missed';
  if (status === 'ambiguous-confirmation') return 'ambiguous-confirmation';
  return null;
}
function eventCode(reason: PaperExitReason): PaperEventCode {
  if (reason === 'target2') return 'closed-target';
  if (reason === 'gap-stop') return 'closed-gap-stop';
  if (reason === 'stop') return 'closed-stop';
  return reason;
}

/** Stop fill with adverse slippage, matching simulateFrozenForecast's stop leg. */
export function conservativeStopPrice(side: 'long' | 'short', stop: number, slippageBps: number) {
  const sign = side === 'long' ? 1 : -1;
  return stop * (1 - sign * slippageBps / 10000);
}

function resolveExit(outcome: ForecastValidationOutcome, forecast: ReadyForecastSide, settings: PaperSettings, entry: number): { price: number; at: number; reason: PaperExitReason; ambiguous: boolean; validationStatus: string } | null {
  if (outcome.status === 'closed' && finite(outcome.exitPrice) && finite(outcome.exitAt) && outcome.exitReason) {
    return { price: outcome.exitPrice, at: outcome.exitAt, reason: outcome.exitReason, ambiguous: false, validationStatus: outcome.status };
  }
  if (outcome.status === 'ambiguous-exit' && finite(outcome.exitAt)) {
    return { price: conservativeStopPrice(forecast.side, forecast.invalidationPrice, settings.slippageBps), at: outcome.exitAt, reason: 'ambiguous-stop', ambiguous: true, validationStatus: outcome.status };
  }
  if (outcome.status === 'restricted-exit' && finite(outcome.exitAt ?? outcome.entryAt)) {
    return { price: entry, at: outcome.exitAt ?? outcome.entryAt!, reason: 'restricted-flat', ambiguous: false, validationStatus: outcome.status };
  }
  if ((outcome.status === 'data-gap') && finite(outcome.entryPrice) && finite(outcome.entryAt)) {
    const at = outcome.exitAt ?? outcome.entryAt;
    return { price: conservativeStopPrice(forecast.side, forecast.invalidationPrice, settings.slippageBps), at, reason: 'data-gap-stop', ambiguous: false, validationStatus: outcome.status };
  }
  return null;
}

function openPosition(state: PaperAccountState, signal: PaperSignal, entry: number, entryAt: number, now: number): PaperPosition | null {
  const forecast = signal.observation.forecast;
  const equity = paperEquity(state);
  const riskBudget = equity * state.settings.riskFraction;
  const distance = Math.abs(entry - forecast.invalidationPrice);
  if (!(riskBudget > 0) || !(distance > 0) || !(entry > 0)) return null;
  const fee = state.settings.feeBps / 10000;
  let quantity = riskBudget / distance;
  const affordable = state.cash / (entry * (1 + fee));
  if (!(affordable > 0)) return null;
  quantity = Math.min(quantity, affordable);
  quantity = Math.floor(quantity * 1e8) / 1e8;
  if (!(quantity > 0) || quantity * entry < 1) return null;
  const entryFee = quantity * entry * fee;
  const reserved = forecast.side === 'short' ? quantity * entry : 0;
  state.cash -= (forecast.side === 'short' ? reserved : quantity * entry) + entryFee;
  state.stats.totalFees += entryFee;
  const position: PaperPosition = {
    id: signal.id, trackKey: signal.trackKey, instrumentKey: signal.instrumentKey,
    market: signal.market, symbol: signal.symbol, interval: signal.interval, name: signal.name,
    side: forecast.side, quantity, entryPrice: entry, entryAt,
    stop: forecast.invalidationPrice, target: forecast.targets[1].price,
    zoneLow: forecast.zoneLow, zoneHigh: forecast.zoneHigh, reserved, entryFee,
  };
  state.positions.push(position);
  pushEvent(state, { at: entryAt || Math.floor(now / 1000), code: 'opened', symbol: signal.symbol, side: forecast.side, price: entry });
  return position;
}

function closePosition(state: PaperAccountState, position: PaperPosition, exit: { price: number; at: number; reason: PaperExitReason; ambiguous: boolean; validationStatus: string }) {
  const fee = state.settings.feeBps / 10000;
  const exitFee = position.quantity * exit.price * fee;
  const pricePnl = position.side === 'long'
    ? position.quantity * (exit.price - position.entryPrice)
    : position.quantity * (position.entryPrice - exit.price);
  const pnl = pricePnl - position.entryFee - exitFee;
  if (position.side === 'long') state.cash += position.quantity * exit.price - exitFee;
  else state.cash += position.reserved + pricePnl - exitFee;
  state.stats.totalFees += exitFee;
  state.stats.totalPnl += pnl;
  state.stats.closed += 1;
  if (pnl > 0) state.stats.wins += 1;
  else state.stats.losses += 1;
  const risk = Math.abs(position.entryPrice - position.stop);
  const trade: PaperTrade = {
    id: position.id, market: position.market, symbol: position.symbol, interval: position.interval, name: position.name,
    side: position.side, quantity: position.quantity,
    entryPrice: position.entryPrice, exitPrice: exit.price, entryAt: position.entryAt, exitAt: exit.at,
    fees: position.entryFee + exitFee, pnl, rMultiple: risk > 0 ? (pnl / position.quantity) / risk : null,
    exitReason: exit.reason, validationStatus: exit.validationStatus, ambiguous: exit.ambiguous,
  };
  state.trades.push(trade);
  if (state.trades.length > 500) state.trades.splice(0, state.trades.length - 500);
  state.positions = state.positions.filter(item => item.id !== position.id);
  pushEvent(state, { at: exit.at, code: eventCode(exit.reason), symbol: position.symbol, side: position.side, price: exit.price, pnl });
  pushEquity(state, exit.at);
}

export function bookValidationOutcome(state: PaperAccountState, signalId: string, outcome: ForecastValidationOutcome, now = Date.now()): PaperAccountState {
  const existing = state.signals.find(signal => signal.id === signalId);
  if (!existing || existing.terminal) return state;
  const key = outcomeKey(outcome);
  if (existing.appliedKey === key) return state;
  const next = clone(state);
  const signal = next.signals.find(item => item.id === signalId)!;
  signal.appliedKey = key;
  const forecast = signal.observation.forecast;
  const hasEntry = finite(outcome.entryPrice) && finite(outcome.entryAt);
  if (!hasEntry) {
    if (!WAITING.has(outcome.status)) {
      signal.terminal = true;
      const code = skipCode(outcome.status);
      if (code) pushEvent(next, { at: outcome.conditionAt ?? Math.floor(now / 1000), code, symbol: signal.symbol, side: forecast.side });
    }
    stamp(next, now);
    return next;
  }
  let position = next.positions.find(item => item.id === signal.id);
  if (!position) {
    const occupied = next.positions.some(item => item.instrumentKey === signal.instrumentKey);
    if (occupied) {
      signal.terminal = true;
      signal.appliedKey = 'overlap-rejected';
      pushEvent(next, { at: outcome.entryAt!, code: 'overlap', symbol: signal.symbol, side: forecast.side });
      stamp(next, now);
      return next;
    }
    position = openPosition(next, signal, outcome.entryPrice!, outcome.entryAt!, now) ?? undefined;
    if (!position) {
      signal.terminal = true;
      signal.appliedKey = 'insufficient-cash';
      pushEvent(next, { at: outcome.entryAt!, code: 'insufficient-cash', symbol: signal.symbol, side: forecast.side, price: outcome.entryPrice });
      stamp(next, now);
      return next;
    }
  }
  const exit = resolveExit(outcome, forecast, next.settings, position.entryPrice);
  if (exit) {
    closePosition(next, position, exit);
    signal.terminal = true;
  }
  stamp(next, now);
  return next;
}

function forceFlat(state: PaperAccountState, signalId: string, reason: PaperExitReason, exitAt: number, now: number): PaperAccountState {
  const current = state.signals.find(signal => signal.id === signalId);
  const position = state.positions.find(item => item.id === signalId);
  if (!current || current.terminal && !position) return state;
  const next = clone(state);
  const signal = next.signals.find(item => item.id === signalId);
  const open = next.positions.find(item => item.id === signalId);
  if (signal) {
    signal.terminal = true;
    signal.appliedKey = reason;
  }
  if (open) {
    const price = conservativeStopPrice(open.side, open.stop, next.settings.slippageBps);
    closePosition(next, open, { price, at: exitAt, reason, ambiguous: false, validationStatus: reason });
  }
  stamp(next, now);
  return next;
}

function instrumentFrom(data: MarketData): PaperInstrument {
  return {
    market: data.instrument.market, symbol: data.instrument.symbol, interval: data.interval,
    name: data.instrument.name, source: data.source, adjustment: data.adjustment,
  };
}
function closedSeries(data: MarketData): MarketData | null {
  try {
    const candles = validationClosedBars(data);
    if (candles.length < 20) return null;
    return { ...data, candles };
  } catch {
    return null;
  }
}
function publishOnBar(data: MarketData, index: number): FrozenForecastObservation | null {
  const prefix = data.candles.slice(0, index + 1);
  const asOf = candleAvailableAt(prefix[index], data.instrument.market, data.interval, data.source);
  const snapshot = { ...data, candles: prefix, asOf: new Date(asOf * 1000).toISOString() };
  const expected = higherInterval(data.instrument.market, data.interval);
  const higher = deriveHigherFromPrimary(snapshot);
  const context = {
    market: data.instrument.market, symbol: data.instrument.symbol, interval: data.interval,
    source: data.source, adjustment: data.adjustment,
  };
  const analysis = analyze(prefix, {
    penMode: 'new', skipCalibration: true, skipTradePlans: true,
    context: { ...context, higher: higher ? { interval: higher.interval, status: 'ready', data: higher } : { interval: expected, status: expected ? 'error' : 'none' } },
  });
  const forecast = buildForecast(prefix, analysis, { ...context, asOf });
  return freezeValidationForecast(forecast, index, 0, analysis.ruleVersion);
}

export function advancePaperTrack(state: PaperAccountState, data: MarketData, minute?: MarketData, now = Date.now()): PaperAccountState {
  const instrument = instrumentFrom(data);
  const key = paperTrackKey(instrument.market, instrument.symbol, instrument.interval);
  const next = clone(state);
  const closed = closedSeries(data);
  if (!closed) {
    next.errors[key] = '已完成K线不足或序列无效，本轮不模拟成交。';
    stamp(next, now);
    return next;
  }
  delete next.errors[key];
  const last = closed.candles.at(-1)!;
  const progress = next.progress[key] ?? { armed: false, scannedThroughTime: -1 };
  // Arm on the previous bar so the latest closed forecast is watched forward.
  // Older bars are not replayed into the account.
  if (!progress.armed) {
    next.progress[key] = { armed: true, scannedThroughTime: closed.candles.at(-2)?.time ?? -1 };
  }
  if (!next.settings.enabled) {
    next.progress[key] = { armed: true, scannedThroughTime: last.time };
  } else {
    const cursor = next.progress[key]?.scannedThroughTime ?? -1;
    const start = closed.candles.findIndex(bar => bar.time > cursor);
    if (start >= 0) {
      const end = Math.min(closed.candles.length, start + MAX_PUBLISH_BARS);
      for (let index = start; index < end; index++) {
        try {
          const observation = publishOnBar(closed, index);
          if (observation && !next.seenIds.includes(observation.id)) {
            const followed = followFrozenForecast(next, instrument, observation, closed.candles[index].time, now);
            next.signals = followed.signals;
            next.seenIds = followed.seenIds;
          }
        } catch (error) {
          next.errors[key] = error instanceof Error ? error.message : '预判计算失败，本根K线未发布模拟信号。';
        }
        next.progress[key] = { armed: true, scannedThroughTime: closed.candles[index].time };
      }
    }
  }
  next.marks[paperInstrumentKey(instrument.market, instrument.symbol)] = last.close;
  const costs = costsOf(next.settings);
  const pending = next.signals.filter(signal => signal.trackKey === key && !signal.terminal);
  const settled: { signal: PaperSignal; outcome: ForecastValidationOutcome }[] = [];
  const missingBars: string[] = [];
  for (const signal of pending) {
    const index = closed.candles.findIndex(bar => bar.time === signal.publishedBarTime);
    if (index < 0) {
      if (next.positions.some(position => position.id === signal.id)) missingBars.push(signal.id);
      else signal.terminal = true;
      continue;
    }
    if (signal.source !== closed.source || signal.adjustment !== closed.adjustment) {
      next.errors[key] = '行情源或复权口径已变化，这笔模拟信号暂停对账。';
      continue;
    }
    try {
      const outcome = simulateFrozenForecast({ ...signal.observation, publicationIndex: index }, closed, costs, closed.candles.length - 1, minute);
      settled.push({ signal, outcome });
    } catch (error) {
      next.errors[key] = error instanceof Error ? error.message : '模拟对账失败。';
    }
  }
  settled.sort((a, b) => (a.outcome.entryAt ?? Infinity) - (b.outcome.entryAt ?? Infinity) || a.signal.observation.publishedAt - b.signal.observation.publishedAt || a.signal.id.localeCompare(b.signal.id));
  let booked = next;
  for (const item of settled) booked = bookValidationOutcome(booked, item.signal.id, item.outcome, now);
  for (const id of missingBars) booked = forceFlat(booked, id, 'history-window', last.time, now);
  pushEquity(booked, last.time);
  const openIds = new Set(booked.positions.map(position => position.id));
  if (booked.signals.length > 300) {
    const droppable = booked.signals.filter(signal => signal.terminal && !openIds.has(signal.id));
    const extra = booked.signals.length - 300;
    if (extra > 0) {
      const drop = new Set(droppable.slice(0, extra).map(signal => signal.id));
      booked.signals = booked.signals.filter(signal => !drop.has(signal.id));
    }
  }
  stamp(booked, now);
  return booked;
}

export interface PaperSnapshot {
  simulation: true; title: '纸面交易'; subtitle: '模拟下单';
  disclaimer: string; fxNote: string; fillNote: string; autoExitNote: string;
  currency: typeof PAPER_CURRENCY;
  settings: PaperSettings;
  cash: number; equity: number; startingBalance: number; returnPct: number;
  winRate: number | null; closedCount: number; wins: number; losses: number;
  totalPnl: number; totalFees: number;
  openPositions: (PaperPosition & { mark: number; unrealizedPnl: number })[];
  closedTrades: PaperTrade[];
  equityCurve: { t: number; equity: number }[];
  tracks: PaperTrack[]; events: PaperEvent[]; errors: Record<string, string>;
  updatedAt: string;
}

export function paperSnapshot(state: PaperAccountState): PaperSnapshot {
  const equity = paperEquity(state);
  const openPositions = state.positions.map(position => {
    const mark = state.marks[position.instrumentKey] ?? position.entryPrice;
    const unrealized = position.side === 'long'
      ? position.quantity * (mark - position.entryPrice) - position.entryFee
      : position.quantity * (position.entryPrice - mark) - position.entryFee;
    return { ...position, mark, unrealizedPnl: unrealized };
  });
  return {
    simulation: true, title: '纸面交易', subtitle: '模拟下单', currency: PAPER_CURRENCY,
    disclaimer: '纸面交易只在本机模拟成交，不会连接交易所或券商，也不会发送真实订单。',
    fxNote: '账户以 USDT 记账。各市场价格按数值记入同一模拟账户，不做汇率换算。',
    fillNote: '入场为确认后的下一根K线开盘，并计入约 5 个基点手续费和 3 个基点不利滑点。止损或第二目标平仓。同一根K线同时碰到止损和目标时，有同源分钟线就按先触及的一侧；否则按止损保守平仓。',
    autoExitNote: state.settings.keepProcessAlive
      ? '已选择关闭窗口后继续模拟。没有工作台窗口时，本机服务也会保持运行。'
      : '默认情况下，没有窗口连接约 90 秒后本机服务会退出；最后一个窗口断开约 5 秒后退出。模拟账户保存在本机，下次启动会从上次扫过的K线继续，不依赖浏览器一直开着页面，但进程退出期间不会实时下单。',
    settings: { ...state.settings },
    cash: state.cash, equity, startingBalance: state.settings.startingBalance,
    returnPct: state.settings.startingBalance ? (equity / state.settings.startingBalance - 1) * 100 : 0,
    winRate: state.stats.closed ? state.stats.wins / state.stats.closed : null,
    closedCount: state.stats.closed, wins: state.stats.wins, losses: state.stats.losses,
    totalPnl: state.stats.totalPnl, totalFees: state.stats.totalFees,
    openPositions, closedTrades: [...state.trades].reverse().slice(0, 80),
    equityCurve: state.equityCurve, tracks: state.tracks.map(track => ({ ...track })),
    events: state.events.map(event => ({ ...event })), errors: { ...state.errors }, updatedAt: state.updatedAt,
  };
}

function isSide(value: unknown): value is 'long' | 'short' { return value === 'long' || value === 'short'; }
function isMarket(value: unknown): value is Market { return value === 'crypto' || value === 'us' || value === 'cn' || value === 'commodity'; }

export function parsePaperAccount(text: string): PaperAccountState | null {
  try {
    const raw = JSON.parse(text) as Partial<PaperAccountState>;
    if (raw.version !== 1 || raw.currency !== PAPER_CURRENCY || !raw.settings || !finite(raw.cash)) return null;
    const settings = normalizePaperSettings(raw.settings);
    if (!Array.isArray(raw.positions) || !Array.isArray(raw.trades) || !Array.isArray(raw.signals) || !Array.isArray(raw.equityCurve)) return null;
    if (raw.positions.length > 100 || raw.trades.length > 5000 || raw.signals.length > 5000) return null;
    for (const position of raw.positions) {
      if (!position || !isSide(position.side) || !isMarket(position.market) || !finite(position.entryPrice) || !finite(position.quantity) || position.quantity <= 0 || !finite(position.entryFee) || !finite(position.reserved)) return null;
    }
    for (const trade of raw.trades) {
      if (!trade || !isSide(trade.side) || !finite(trade.pnl) || !finite(trade.entryPrice) || !finite(trade.exitPrice) || !finite(trade.fees)) return null;
    }
    const state = raw as PaperAccountState;
    state.settings = settings;
    state.seenIds = Array.isArray(raw.seenIds) ? raw.seenIds.filter((id): id is string => typeof id === 'string').slice(-4000) : [];
    state.tracks = Array.isArray(raw.tracks) ? raw.tracks.filter(track => track && isMarket(track.market) && typeof track.symbol === 'string').slice(0, MAX_PAPER_TRACKS) : [];
    state.progress = raw.progress && typeof raw.progress === 'object' ? raw.progress : {};
    state.marks = raw.marks && typeof raw.marks === 'object' ? raw.marks : {};
    state.events = Array.isArray(raw.events) ? raw.events.filter(event => event && typeof event.code === 'string').slice(0, 80) : [];
    state.errors = raw.errors && typeof raw.errors === 'object' ? raw.errors : {};
    state.stats = raw.stats && finite(raw.stats.closed) && finite(raw.stats.wins) && finite(raw.stats.totalPnl) && finite(raw.stats.totalFees)
      ? raw.stats : emptyStats();
    if (!state.equityCurve.length) state.equityCurve = [{ t: 0, equity: paperEquity(state) }];
    if (state.trades.length > 500) state.trades = state.trades.slice(-500);
    return state;
  } catch {
    return null;
  }
}
