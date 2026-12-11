import type { Interval, Market, MarketData } from './market-types.ts';
import {
  advancePaperTrack, createPaperAccount, paperSnapshot, resetPaperAccount, setPaperTracks, updatePaperSettings,
  type PaperAccountState, type PaperSettings, type PaperTrack,
} from './paper-trading.ts';
import { defaultPaperAccountPath, readPaperAccount, savePaperAccount } from './paper-store.ts';

export { defaultPaperAccountPath };

const INTERVALS: readonly Interval[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
type CandleLoader = (market: Market, symbol: string, interval: Interval, limit: number) => Promise<MarketData>;

export interface PaperServiceOptions {
  getCandles: CandleLoader;
  accountPath: string;
  pollMs?: number;
  now?: () => number;
  onKeepAlive?: (active: boolean) => void;
}

/**
 * Background paper loop for the local server. Network access is only the
 * injected candle loader. Orders never leave this process.
 */
export function createPaperService(options: PaperServiceOptions) {
  const now = options.now ?? Date.now;
  let state: PaperAccountState = createPaperAccount({}, now());
  let chain: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;
  const pollMs = Math.max(15_000, options.pollMs ?? 60_000);

  const enqueue = <T>(task: () => Promise<T> | T): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  const keepAlive = () => state.settings.enabled && state.settings.keepProcessAlive;
  const emit = () => options.onKeepAlive?.(keepAlive());
  const jobs = () => {
    const map = new Map<string, { market: Market; symbol: string; interval: Interval }>();
    const add = (market: Market, symbol: string, interval: Interval) => {
      if (!INTERVALS.includes(interval)) return;
      map.set([market, symbol, interval].join('\u001f'), { market, symbol, interval });
    };
    if (state.settings.enabled) for (const track of state.tracks) add(track.market, track.symbol, state.settings.interval);
    for (const position of state.positions) add(position.market, position.symbol, position.interval);
    for (const signal of state.signals) if (!signal.terminal) add(signal.market, signal.symbol, signal.interval);
    return [...map.values()];
  };
  const signature = (value: PaperAccountState) => JSON.stringify([
    value.cash, value.positions, value.trades.length, value.stats, value.progress, value.errors,
    value.signals.map(signal => [signal.id, signal.appliedKey, signal.terminal]),
    value.tracks, value.settings, value.equityCurve.length, value.events.length,
  ]);
  async function tick() {
    const planned = jobs();
    if (!planned.length) return;
    const before = signature(state);
    for (const job of planned) {
      const key = [job.market, job.symbol, job.interval].join('\u001f');
      try {
        const data = await options.getCandles(job.market, job.symbol, job.interval, 800);
        state = advancePaperTrack(state, data, undefined, now());
      } catch (error) {
        state = { ...state, errors: { ...state.errors, [key]: error instanceof Error ? error.message : '行情暂时无法用于模拟下单。' } };
      }
    }
    if (signature(state) !== before) await savePaperAccount(options.accountPath, state);
  }
  async function mutate(task: (current: PaperAccountState) => PaperAccountState) {
    state = task(state);
    emit();
    await savePaperAccount(options.accountPath, state);
    return snapshot();
  }
  function snapshot() {
    return { ...paperSnapshot(state), accountPath: options.accountPath, keepProcessAlive: keepAlive() };
  }
  function fail(error: string) { return { status: 400, value: { error } }; }

  return {
    start() {
      if (started) return enqueue(() => undefined);
      started = true;
      timer = setInterval(() => { void enqueue(tick); }, pollMs);
      return enqueue(async () => {
        const loaded = await readPaperAccount(options.accountPath);
        if (loaded) state = loaded;
        emit();
        await tick();
      });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    flush: () => enqueue(() => undefined),
    snapshot,
    status: () => ({ simulation: true as const, enabled: state.settings.enabled, keepProcessAlive: keepAlive(), openPositions: state.positions.length }),
    handle(method: string, pathname: string, body: unknown) {
      if (!pathname.startsWith('/api/paper')) return Promise.resolve(null);
      if (pathname === '/api/paper' && method === 'GET') return enqueue(() => ({ status: 200, value: snapshot() }));
      if (method !== 'POST') return Promise.resolve({ status: 405, value: { error: 'POST required' } });
      return enqueue(async () => {
        if (pathname === '/api/paper/reset') {
          const starting = body && typeof body === 'object' && 'startingBalance' in body ? Number((body as { startingBalance: unknown }).startingBalance) : undefined;
          if (starting !== undefined && (!Number.isFinite(starting) || starting < 100 || starting > 1e9)) return fail('起始资金需在 100 到 10 亿之间。');
          const value = await mutate(current => resetPaperAccount(current, starting, now()));
          return { status: 200, value };
        }
        if (pathname === '/api/paper/settings') {
          if (!body || typeof body !== 'object') return fail('缺少设置。');
          const patch = body as Partial<PaperSettings>;
          const next: Partial<PaperSettings> = {};
          if ('enabled' in patch) next.enabled = patch.enabled === true;
          if ('keepProcessAlive' in patch) next.keepProcessAlive = patch.keepProcessAlive === true;
          if ('riskFraction' in patch) {
            const risk = Number(patch.riskFraction);
            if (!Number.isFinite(risk) || risk < 0.001 || risk > 0.05) return fail('单笔风险需在权益的 0.1% 到 5% 之间。');
            next.riskFraction = risk;
          }
          if ('startingBalance' in patch) {
            const starting = Number(patch.startingBalance);
            if (!Number.isFinite(starting) || starting < 100 || starting > 1e9) return fail('起始资金需在 100 到 10 亿之间。');
            next.startingBalance = starting;
          }
          const value = await mutate(current => updatePaperSettings(current, next, now()));
          return { status: 200, value };
        }
        if (pathname === '/api/paper/tracks') {
          if (!body || typeof body !== 'object') return fail('缺少跟踪列表。');
          const payload = body as { interval?: unknown; instruments?: unknown };
          const interval = typeof payload.interval === 'string' && INTERVALS.includes(payload.interval as Interval) ? payload.interval as Interval : null;
          if (!interval) return fail('周期无效。');
          if (!Array.isArray(payload.instruments)) return fail('跟踪列表无效。');
          const tracks = payload.instruments.filter((item): item is PaperTrack => !!item && typeof item === 'object');
          const value = await mutate(current => setPaperTracks(current, tracks, interval, now()));
          return { status: 200, value };
        }
        return { status: 404, value: { error: 'Unknown paper endpoint' } };
      });
    },
  };
}
