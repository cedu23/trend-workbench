import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Candle, MarketData } from '../lib/market-types.ts';
import type { ReadyForecastSide } from '../lib/forecast-types.ts';
import { simulateFrozenForecast, type FrozenForecastObservation } from '../lib/forecast-validation.ts';
import { syntheticDaily } from './synthetic-daily.ts';
import {
  advancePaperTrack, bookValidationOutcome, conservativeStopPrice, createPaperAccount, followFrozenForecast,
  paperEquity, paperSnapshot, paperTrackKey, resetPaperAccount, setPaperTracks, updatePaperSettings,
  type PaperInstrument,
} from '../lib/paper-trading.ts';
import { readPaperAccount, savePaperAccount } from '../lib/paper-store.ts';
import { createPaperService } from '../lib/paper-service.ts';

const start = Date.UTC(2025, 0, 1) / 1000;
const bar = (i: number, open: number, high: number, low: number, close: number): Candle => ({ time: start + i * 3600, open, high, low, close, volume: 100, closed: true });
const instrument: PaperInstrument = { market: 'crypto', symbol: 'BTCUSDT', interval: '1h', name: 'Bitcoin', source: 'Binance', adjustment: '不复权' };
const data = (candles: Candle[], interval: MarketData['interval'] = '1h'): MarketData => ({
  instrument: { id: 'crypto:BTCUSDT', symbol: 'BTCUSDT', market: 'crypto', exchange: 'Binance', name: 'Bitcoin', currency: 'USDT' },
  interval, source: 'Binance', adjustment: '不复权',
  asOf: new Date((candles.at(-1)!.time + (interval === '1d' ? 86400 : 3600)) * 1000).toISOString(),
  candles, delayNotice: 'fixture', warnings: [], availableIntervals: [interval],
});
const side = (buy = true): ReadyForecastSide => ({
  status: 'ready', id: 'frozen', side: buy ? 'long' : 'short', kind: buy ? 'breakout' : 'breakdown',
  triggerRule: buy ? 'close-above' : 'close-below', basis: ['confirmed-fractal'],
  zoneLow: 100, zoneHigh: 102, triggerPrice: buy ? 100.5 : 101.5, invalidationPrice: buy ? 90 : 112,
  targets: [
    { price: buy ? 110 : 92, source: 'atr-reference', estimated: true, time: null, index: null, confirmedAt: null },
    { price: buy ? 120 : 82, source: 'atr-reference', estimated: true, time: null, index: null, confirmedAt: null },
  ],
  anchor: { price: 101, source: 'confirmed-fractal', estimated: false, time: start, index: 0, confirmedAt: 0 },
});
const observation = (buy = true): FrozenForecastObservation => ({
  id: buy ? 'sample-long' : 'sample-short', publishedAt: start + 3600, publicationIndex: 0, referencePrice: buy ? 99 : 103,
  modelVersion: 'fixture', parameterVersion: 'fixture', analysisVersion: 'fixture', window: 1,
  forecast: side(buy), regime: undefined, shadowAccepted: true, duplicateGeometry: false,
});
const normal = () => [bar(0, 99, 100, 98, 99), bar(1, 99, 103, 98, 101), bar(2, 101, 105, 100, 103), bar(3, 103, 122, 102, 119)];

function bookFixture(candles: Candle[], buy = true, settings?: { feeBps?: number; slippageBps?: number }, minute?: MarketData) {
  const costs = { feeBps: settings?.feeBps ?? 5, slippageBps: settings?.slippageBps ?? 3 };
  const obs = observation(buy);
  const outcome = simulateFrozenForecast(obs, data(candles), costs, candles.length - 1, minute);
  let state = createPaperAccount({ ...settings, enabled: true, interval: '1h' }, start * 1000);
  state = followFrozenForecast(state, instrument, obs, candles[0].time, start * 1000);
  state = bookValidationOutcome(state, obs.id, outcome, start * 1000);
  return { state, outcome, costs };
}

test('target fill charges both legs and matches the validation R multiple', () => {
  const { state, outcome } = bookFixture(normal());
  assert.equal(outcome.status, 'closed');
  assert.equal(outcome.exitReason, 'target2');
  assert.equal(state.positions.length, 0);
  assert.equal(state.trades.length, 1);
  const trade = state.trades[0];
  const entry = 101 * 1.0003, exit = 120 * 0.9997;
  const net = (exit - entry) - (entry + exit) * 0.0005;
  assert.ok(Math.abs(trade.entryPrice - entry) < 1e-9);
  assert.ok(Math.abs(trade.exitPrice - exit) < 1e-9);
  assert.ok(Math.abs(trade.fees - trade.quantity * (entry + exit) * 0.0005) < 1e-8);
  assert.ok(Math.abs(trade.pnl - trade.quantity * net) < 1e-6);
  assert.ok(Math.abs(trade.rMultiple! - outcome.netR!) < 1e-8);
  assert.equal(trade.exitReason, 'target2');
  assert.equal(trade.ambiguous, false);
  assert.ok(trade.pnl > 0);
  assert.equal(state.stats.wins, 1);
  assert.ok(Math.abs(state.cash - (10_000 + trade.pnl)) < 1e-6);
  assert.ok(Math.abs(paperEquity(state) - state.cash) < 1e-8);
});

test('a gap through the frozen stop exits at the worse open', () => {
  const rows = normal();
  rows[3] = bar(3, 80, 85, 78, 82);
  const { state, outcome } = bookFixture(rows, true, { feeBps: 0, slippageBps: 0 });
  assert.equal(outcome.exitReason, 'gap-stop');
  assert.equal(state.trades[0].exitReason, 'gap-stop');
  assert.equal(state.trades[0].exitPrice, 80);
  assert.ok(state.trades[0].pnl < 0);
  assert.equal(state.stats.losses, 1);
  assert.equal(state.stats.wins, 0);
});

test('same-bar stop and target without minute evidence flattens at the stop', () => {
  const rows = normal();
  rows[2] = bar(2, 101, 125, 85, 110);
  const { state, outcome } = bookFixture(rows);
  assert.equal(outcome.status, 'ambiguous-exit');
  assert.equal(outcome.exitPrice, undefined);
  const trade = state.trades[0];
  const entry = 101 * 1.0003;
  const exit = conservativeStopPrice('long', 90, 3);
  const net = (exit - entry) - (entry + exit) * 0.0005;
  assert.equal(trade.exitReason, 'ambiguous-stop');
  assert.equal(trade.ambiguous, true);
  assert.equal(trade.validationStatus, 'ambiguous-exit');
  assert.ok(Math.abs(trade.exitPrice - exit) < 1e-9);
  assert.ok(Math.abs(trade.pnl - trade.quantity * net) < 1e-6);
  assert.ok(trade.pnl < 0);
  assert.equal(state.stats.wins, 0);
  assert.equal(paperSnapshot(state).winRate, 0);
});

test('minute evidence of the first touch is kept instead of forcing the stop', () => {
  const rows = normal();
  const parent = rows[2] = bar(2, 101, 121, 89, 101);
  const primary = data(rows);
  const minutes: MarketData = { ...primary, interval: '1m', candles: Array.from({ length: 60 }, (_, i) => ({ ...parent, time: parent.time + i * 60, high: 102, low: 100 })) };
  minutes.candles[3].high = parent.high;
  minutes.candles[14].low = parent.low;
  const { state, outcome } = bookFixture(rows, true, undefined, minutes);
  assert.equal(outcome.status, 'closed');
  assert.equal(outcome.intrabarResolution, 'minute');
  assert.equal(outcome.exitReason, 'target2');
  assert.equal(state.trades[0].exitReason, 'target2');
  assert.equal(state.trades[0].ambiguous, false);
  assert.ok(state.trades[0].pnl > 0);
});

test('short fills use adverse slippage on both legs', () => {
  const rows = [bar(0, 103, 104, 102, 103), bar(1, 103, 104, 100, 101), bar(2, 101, 104, 99, 100), bar(3, 100, 101, 80, 81)];
  const { state, outcome } = bookFixture(rows, false);
  assert.equal(outcome.status, 'closed');
  const entry = 101 * 0.9997, exit = 82 * 1.0003;
  const trade = state.trades[0];
  assert.ok(Math.abs(trade.entryPrice - entry) < 1e-9);
  assert.ok(Math.abs(trade.exitPrice - exit) < 1e-9);
  assert.equal(trade.side, 'short');
  assert.ok(Math.abs(trade.rMultiple! - outcome.netR!) < 1e-8);
  assert.ok(trade.pnl > 0);
  assert.ok(state.cash > 10_000);
});

test('an opening outside the frozen zone does not open a position', () => {
  const rows = normal();
  rows[2] = bar(2, 106, 107, 100, 101);
  rows[3] = bar(3, 101, 122, 100, 119);
  const { state, outcome } = bookFixture(rows);
  assert.equal(outcome.status, 'skipped-entry');
  assert.equal(state.positions.length, 0);
  assert.equal(state.trades.length, 0);
  assert.equal(state.cash, 10_000);
  assert.equal(state.events[0].code, 'skipped-entry');
});

test('a second signal on the same instrument is rejected while the first is open', () => {
  const first = observation();
  const second: FrozenForecastObservation = { ...observation(), id: 'later', publishedAt: start + 7200 };
  let state = createPaperAccount({}, start * 1000);
  state = followFrozenForecast(state, instrument, first, start, start * 1000);
  state = followFrozenForecast(state, instrument, second, start + 3600, start * 1000);
  const open = simulateFrozenForecast(first, data(normal().slice(0, 3)));
  assert.equal(open.status, 'open');
  state = bookValidationOutcome(state, first.id, open, start * 1000);
  assert.equal(state.positions.length, 1);
  state = bookValidationOutcome(state, second.id, { ...open, id: second.id, entryAt: open.entryAt! + 60 }, start * 1000);
  assert.equal(state.positions.length, 1);
  assert.equal(state.events.some(event => event.code === 'overlap'), true);
  assert.equal(state.trades.length, 0);
});

test('cash that cannot fund the minimum notional does not open a second trade', () => {
  const rows = normal();
  let state = createPaperAccount({ startingBalance: 1000, riskFraction: 0.05, feeBps: 0, slippageBps: 0 }, start * 1000);
  const obs = observation();
  obs.forecast = { ...obs.forecast, invalidationPrice: 100.5 };
  state = followFrozenForecast(state, instrument, obs, rows[0].time, start * 1000);
  const outcome = simulateFrozenForecast(observation(), data(rows), { feeBps: 0, slippageBps: 0 });
  state = bookValidationOutcome(state, obs.id, { ...outcome, status: 'open', exitAt: undefined, exitPrice: undefined, exitReason: undefined, netReturnPct: undefined, netR: undefined }, start * 1000);
  assert.equal(state.positions.length, 1);
  assert.ok(1000 - state.cash > 900);
  const another: FrozenForecastObservation = { ...observation(), id: 'again' };
  state = followFrozenForecast(state, { ...instrument, symbol: 'ETHUSDT' }, another, rows[0].time, start * 1000);
  state = bookValidationOutcome(state, another.id, { ...outcome, id: 'again', status: 'open', exitAt: undefined, exitPrice: undefined, exitReason: undefined }, start * 1000);
  assert.equal(state.positions.length, 1);
  assert.equal(state.events.some(event => event.code === 'insufficient-cash'), true);
});

test('the first live scan watches only the newest bar and does not backfill trades', () => {
  const candles = syntheticDaily(80);
  const state = advancePaperTrack(createPaperAccount({ enabled: true, interval: '1d' }, start * 1000), data(candles, '1d'), undefined, start * 1000);
  const key = paperTrackKey('crypto', 'BTCUSDT', '1d');
  assert.equal(state.progress[key].armed, true);
  assert.equal(state.progress[key].scannedThroughTime, candles.at(-1)!.time);
  assert.equal(state.trades.length, 0);
  assert.equal(state.positions.length, 0);
  assert.ok(state.signals.every(signal => signal.publishedBarTime === candles.at(-1)!.time));
});

test('pausing moves the scan cursor forward without publishing new signals', () => {
  const candles = syntheticDaily(40);
  let state = advancePaperTrack(createPaperAccount({ enabled: false, interval: '1d' }), data(candles, '1d'));
  const key = paperTrackKey('crypto', 'BTCUSDT', '1d');
  assert.equal(state.signals.length, 0);
  const extra = syntheticDaily(41);
  state = advancePaperTrack(state, data(extra, '1d'));
  assert.equal(state.settings.enabled, false);
  assert.equal(state.signals.length, 0);
  assert.equal(state.progress[key].scannedThroughTime, extra.at(-1)!.time);
});

test('reset clears positions, restores cash and keeps the tracked symbols', () => {
  const { state: traded } = bookFixture(normal());
  const tracked = setPaperTracks(traded, [{ id: 'crypto:BTCUSDT', market: 'crypto', symbol: 'BTCUSDT', name: 'Bitcoin', exchange: 'Binance', currency: 'USDT' }], '1h');
  assert.equal(tracked.trades.length, 1);
  const reset = resetPaperAccount(tracked, 25_000, 1_800_000_000_000);
  assert.equal(reset.cash, 25_000);
  assert.equal(reset.settings.startingBalance, 25_000);
  assert.equal(reset.positions.length, 0);
  assert.equal(reset.trades.length, 0);
  assert.equal(reset.signals.length, 0);
  assert.equal(reset.stats.closed, 0);
  assert.equal(reset.stats.totalPnl, 0);
  assert.equal(paperEquity(reset), 25_000);
  assert.equal(reset.tracks.length, 1);
  assert.equal(reset.tracks[0].symbol, 'BTCUSDT');
  assert.equal(reset.events[0].code, 'reset');
  assert.equal(Object.keys(reset.progress).length, 0);
});

test('account state round-trips through the local JSON file and a corrupt file is set aside', async () => {
  const { state } = bookFixture(normal());
  const directory = await mkdtemp(join(tmpdir(), 'paper-account-'));
  const path = join(directory, 'paper-account.json');
  await savePaperAccount(path, state);
  const loaded = await readPaperAccount(path);
  assert.ok(loaded);
  assert.equal(loaded!.cash, state.cash);
  assert.equal(loaded!.trades[0].pnl, state.trades[0].pnl);
  assert.equal(loaded!.trades[0].rMultiple, state.trades[0].rMultiple);
  assert.equal(loaded!.trades[0].exitReason, 'target2');
  assert.equal(loaded!.settings.feeBps, 5);
  assert.equal(loaded!.settings.slippageBps, 3);
  await writeFile(path, '{not json');
  assert.equal(await readPaperAccount(path), null);
  const names = await readdir(directory);
  assert.equal(names.some(name => name.includes('.corrupt-')), true);
});

test('the local service resets, persists and does not accept fee overrides', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-service-'));
  const path = join(directory, 'paper-account.json');
  const service = createPaperService({
    accountPath: path,
    pollMs: 60_000,
    now: () => 1_700_000_000_000,
    getCandles: async () => data(syntheticDaily(30), '1h'),
  });
  await service.start();
  const settings = await service.handle('POST', '/api/paper/settings', { feeBps: 0, slippageBps: 0, riskFraction: 0.02, startingBalance: 20_000 });
  assert.equal(settings && 'status' in settings ? settings.status : 0, 200);
  const view = service.snapshot();
  assert.equal(view.settings.feeBps, 5);
  assert.equal(view.settings.slippageBps, 3);
  assert.equal(view.settings.riskFraction, 0.02);
  assert.equal(view.cash, 20_000);
  const tracks = await service.handle('POST', '/api/paper/tracks', {
    interval: '1h',
    instruments: [{ id: 'crypto:BTCUSDT', market: 'crypto', symbol: 'BTCUSDT', name: 'Bitcoin', exchange: 'Binance', currency: 'USDT' }],
  });
  assert.equal(tracks && 'status' in tracks ? tracks.status : 0, 200);
  const reset = await service.handle('POST', '/api/paper/reset', { startingBalance: 12_345 });
  assert.equal(reset && 'status' in reset ? reset.status : 0, 200);
  assert.equal(service.snapshot().cash, 12_345);
  assert.equal(service.snapshot().openPositions.length, 0);
  assert.equal(service.snapshot().simulation, true);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.cash, 12_345);
  assert.equal(saved.settings.feeBps, 5);
  const rejected = await service.handle('POST', '/api/paper/settings', { riskFraction: 0.5 });
  assert.equal(rejected && 'status' in rejected ? rejected.status : 0, 400);
  service.stop();
});

test('changing the flat starting balance does not rescale an account that already traded', () => {
  const { state } = bookFixture(normal());
  const updated = updatePaperSettings(state, { startingBalance: 50_000 });
  assert.equal(updated.settings.startingBalance, 50_000);
  assert.equal(updated.cash, state.cash);
  assert.equal(updated.trades.length, 1);
});
