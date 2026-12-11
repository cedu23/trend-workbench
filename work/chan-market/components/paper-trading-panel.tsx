"use client";

import { useEffect, useMemo, useState } from 'react';
import { useLanguage } from '@/lib/language';
import { selectWatchInstruments } from '@/lib/watch-monitor';
import type { Instrument, Interval } from '@/lib/market-types';

interface PaperPoint { t: number; equity: number }
interface PaperPosition {
  id: string; symbol: string; side: 'long' | 'short'; interval: string; quantity: number;
  entryPrice: number; entryAt: number; stop: number; target: number; mark: number; unrealizedPnl: number;
}
interface PaperTrade {
  id: string; symbol: string; side: 'long' | 'short'; interval: string; quantity: number;
  entryPrice: number; exitPrice: number; entryAt: number; exitAt: number;
  fees: number; pnl: number; rMultiple: number | null; exitReason: string; ambiguous: boolean;
}
interface PaperEvent { at: number; code: string; symbol: string; side?: 'long' | 'short'; price?: number; pnl?: number }
interface PaperSnapshot {
  simulation: true; title: string; subtitle: string; disclaimer: string; fxNote: string; fillNote: string; autoExitNote: string;
  currency: string; accountPath?: string;
  settings: { startingBalance: number; feeBps: number; slippageBps: number; riskFraction: number; enabled: boolean; keepProcessAlive: boolean; interval: string };
  cash: number; equity: number; returnPct: number; winRate: number | null;
  closedCount: number; wins: number; losses: number; totalPnl: number; totalFees: number;
  openPositions: PaperPosition[]; closedTrades: PaperTrade[]; equityCurve: PaperPoint[];
  events: PaperEvent[]; errors: Record<string, string>;
}

const events: Record<string, [string, string]> = {
  opened: ['模拟开仓', 'Simulated entry'],
  'closed-target': ['目标平仓', 'Target exit'],
  'closed-stop': ['止损平仓', 'Stop exit'],
  'closed-gap-stop': ['跳空止损', 'Gap stop'],
  'ambiguous-stop': ['同根双触及，按止损', 'Ambiguous bar, stopped'],
  'restricted-flat': ['受限平仓，不计价格收益', 'Restricted flat exit'],
  'data-gap-stop': ['数据缺口，按止损', 'Data gap, stopped'],
  'history-window': ['历史窗口移出，按止损', 'History window, stopped'],
  'skipped-entry': ['开盘价越出区间，未追单', 'Open outside zone'],
  'insufficient-cash': ['可用资金不足', 'Not enough cash'],
  overlap: ['已有持仓，未再开', 'Already in a position'],
  'ineligible-short': ['A股不做空模拟', 'A-share short skipped'],
  expired: ['确认窗口结束', 'Confirmation expired'],
  invalidated: ['入场前已失效', 'Invalidated before entry'],
  missed: ['确认时已离开区间', 'Missed the entry zone'],
  'ambiguous-confirmation': ['确认K线同时碰到止损或目标', 'Ambiguous confirmation'],
  reset: ['账户已重置', 'Account reset'],
};
const exits: Record<string, [string, string]> = {
  target2: ['第二目标', 'Target 2'], stop: ['止损', 'Stop'], 'gap-stop': ['跳空止损', 'Gap stop'],
  'ambiguous-stop': ['同根不明，按止损', 'Ambiguous stop'], 'restricted-flat': ['受限平仓', 'Restricted'],
  'data-gap-stop': ['缺口止损', 'Gap in data'], 'history-window': ['窗口止损', 'Window stop'],
};

function money(value: number, locale: string) {
  return value.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function price(value: number, locale: string) {
  const digits = Math.abs(value) >= 1000 ? 2 : Math.abs(value) >= 1 ? 4 : 6;
  return value.toLocaleString(locale, { maximumFractionDigits: digits });
}
function clock(seconds: number, locale: string) {
  return new Date(seconds * 1000).toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function EquityCurve({ points, label }: { points: PaperPoint[]; label: string }) {
  if (points.length < 2) return <p className="paper-empty">{label}</p>;
  const width = 640, height = 168, pad = 10;
  const values = points.map(point => point.equity);
  const low = Math.min(...values), high = Math.max(...values);
  const span = high - low || 1;
  const path = points.map((point, index) => {
    const x = pad + ((width - pad * 2) * index) / (points.length - 1);
    const y = height - pad - ((height - pad * 2) * (point.equity - low)) / span;
    return `${index ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(' ');
  const up = values.at(-1)! >= values[0];
  return <svg className="paper-curve" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
    <path d={path} className={up ? 'up' : 'down'} />
  </svg>;
}

export default function PaperTradingPanel({ watchlist, interval }: { watchlist: Instrument[]; interval: Interval }) {
  const { t, locale } = useLanguage();
  const [snapshot, setSnapshot] = useState<PaperSnapshot | null>(null);
  const [offline, setOffline] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [balance, setBalance] = useState('10000');
  const [busy, setBusy] = useState(false);
  const tracked = useMemo(() => selectWatchInstruments(watchlist).map(item => ({
    id: item.id, symbol: item.symbol, name: item.name, market: item.market, exchange: item.exchange, currency: item.currency,
  })), [watchlist]);
  const trackedKey = JSON.stringify([interval, tracked]);

  async function load(signal?: AbortSignal) {
    const response = await fetch('/api/paper', { signal, cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    const body = await response.json() as PaperSnapshot;
    setSnapshot(body);
    setOffline(false);
  }
  useEffect(() => {
    if (snapshot && document.activeElement?.id !== 'paper-balance') setBalance(String(snapshot.settings.startingBalance));
  }, [snapshot]);
  useEffect(() => {
    const controller = new AbortController();
    const pull = () => { void load(controller.signal).catch(() => { if (!controller.signal.aborted) setOffline(true); }); };
    pull();
    const timer = window.setInterval(pull, 8000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/paper/tracks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interval, instruments: tracked }), signal: controller.signal,
    }).then(response => { if (response.ok) return load(controller.signal); }).catch(() => undefined);
    return () => controller.abort();
  }, [trackedKey]);

  async function post(path: string, body: unknown) {
    setBusy(true);
    try {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (response.ok) setSnapshot(await response.json());
    } finally { setBusy(false); }
  }

  const settings = snapshot?.settings;
  const errors = snapshot ? Object.values(snapshot.errors) : [];
  return <section className="paper-panel panel" id="paper-trading" aria-labelledby="paper-trading-title">
    <header className="paper-head">
      <div>
        <p className="paper-kicker"><span className="paper-sim" />{t('纸面交易', 'Paper trading')} · {t('模拟下单', 'Simulated orders')}</p>
        <h2 id="paper-trading-title">{t('模拟账户', 'Simulated account')}</h2>
      </div>
      <p className="paper-banner">{t('不会连接交易所或券商，不会使用交易密钥，也不会发送真实订单。', 'No exchange, broker, trading credential, or live order is used.')}</p>
    </header>
    {offline && <p className="paper-offline" role="status">{t('还没有连上本机纸面交易服务。请从本机工作台打开。', 'The local paper-trading service is not connected. Open the workbench on this computer.')}</p>}
    {snapshot && <>
      <div className="paper-stats">
        <article><span>{t('权益', 'Equity')}</span><strong>{money(snapshot.equity, locale)}</strong><small>{snapshot.currency} · {snapshot.returnPct >= 0 ? '+' : ''}{snapshot.returnPct.toFixed(2)}%</small></article>
        <article><span>{t('现金', 'Cash')}</span><strong>{money(snapshot.cash, locale)}</strong><small>{t('起始', 'Start')} {money(snapshot.settings.startingBalance, locale)}</small></article>
        <article><span>{t('已平仓盈亏', 'Closed P&L')}</span><strong className={snapshot.totalPnl >= 0 ? 'positive' : 'negative'}>{snapshot.totalPnl >= 0 ? '+' : ''}{money(snapshot.totalPnl, locale)}</strong><small>{t('费用', 'Fees')} {money(snapshot.totalFees, locale)}</small></article>
        <article><span>{t('胜率', 'Win rate')}</span><strong>{snapshot.winRate === null ? '—' : `${(snapshot.winRate * 100).toFixed(1)}%`}</strong><small>{snapshot.wins} / {snapshot.closedCount}</small></article>
      </div>
      <EquityCurve points={snapshot.equityCurve} label={t(`模拟权益曲线，最新 ${money(snapshot.equity, locale)} ${snapshot.currency}`, `Simulated equity curve, latest ${money(snapshot.equity, locale)} ${snapshot.currency}`)} />
      <div className="paper-controls">
        <label>{t('重置后的起始资金', 'Starting balance after reset')}
          <input id="paper-balance" inputMode="decimal" value={balance} onChange={event => setBalance(event.target.value)} onBlur={() => { const value = Number(balance); if (value >= 100 && value <= 1e9) void post('/api/paper/settings', { startingBalance: value }); }} aria-describedby="paper-balance-note" />
        </label>
        <span id="paper-balance-note">{t('空账户修改起始资金会立即生效；已有成交时，只在重置时生效。', 'On a flat account this applies immediately. After trades, it applies on reset.')}</span>
        <label className="paper-check"><input type="checkbox" checked={settings?.enabled !== false} disabled={busy} onChange={event => void post('/api/paper/settings', { enabled: event.target.checked })} />{t('自动根据预判模拟开平仓', 'Automatically simulate entries and exits')}</label>
        <label className="paper-check"><input type="checkbox" checked={settings?.keepProcessAlive === true} disabled={busy} onChange={event => void post('/api/paper/settings', { keepProcessAlive: event.target.checked })} />{t('关闭窗口后继续在本机模拟', 'Keep simulating after the window closes')}</label>
        <label>{t('单笔风险（占权益）', 'Risk per trade')}
          <input type="number" min={0.1} max={5} step={0.1} value={((settings?.riskFraction ?? 0.01) * 100)} disabled={busy} onChange={event => {
            const percent = Number(event.target.value);
            if (percent >= 0.1 && percent <= 5) void post('/api/paper/settings', { riskFraction: percent / 100 });
          }} />
        </label>
        {confirmReset
          ? <button type="button" className="paper-danger" disabled={busy} onClick={() => { setConfirmReset(false); void post('/api/paper/reset', { startingBalance: Number(balance) || snapshot.settings.startingBalance }); }}>{t('确认重置模拟账户', 'Confirm reset')}</button>
          : <button type="button" disabled={busy} onClick={() => setConfirmReset(true)}>{t('重置模拟账户', 'Reset account')}</button>}
      </div>
      <p className="paper-note">{snapshot.fillNote}</p>
      <p className="paper-note">{snapshot.fxNote}</p>
      <p className="paper-note">{snapshot.autoExitNote}</p>
      <p className="paper-note">{t(`手续费 ${snapshot.settings.feeBps} bp，滑点 ${snapshot.settings.slippageBps} bp，与离线验证默认值相同。当前跟踪 ${interval} 周期的自选，最多 12 个。`, `${snapshot.settings.feeBps} bp fees and ${snapshot.settings.slippageBps} bp slippage, the same defaults as offline validation. Tracking the ${interval} watchlist, up to 12 symbols.`)}</p>
      {snapshot.accountPath && <p className="paper-path"><span>{t('账户文件', 'Account file')}</span> <code>{snapshot.accountPath}</code></p>}
      {!!errors.length && <ul className="paper-errors">{errors.map(error => <li key={error}>{error}</li>)}</ul>}
      <div className="paper-columns">
        <div>
          <h3>{t('持仓', 'Open positions')} <span>{snapshot.openPositions.length}</span></h3>
          {snapshot.openPositions.length ? <div className="paper-table-wrap" tabIndex={0}><table className="paper-table">
            <thead><tr><th>{t('标的', 'Symbol')}</th><th>{t('方向', 'Side')}</th><th>{t('数量', 'Qty')}</th><th>{t('入场', 'Entry')}</th><th>{t('止损', 'Stop')}</th><th>{t('目标', 'Target')}</th><th>{t('浮动盈亏', 'Open P&L')}</th></tr></thead>
            <tbody>{snapshot.openPositions.map(position => <tr key={position.id}>
              <td>{position.symbol} <small>{position.interval}</small></td>
              <td className={position.side === 'long' ? 'positive' : 'negative'}>{position.side === 'long' ? t('多', 'Long') : t('空', 'Short')}</td>
              <td>{price(position.quantity, locale)}</td>
              <td>{price(position.entryPrice, locale)}<small>{clock(position.entryAt, locale)}</small></td>
              <td>{price(position.stop, locale)}</td>
              <td>{price(position.target, locale)}</td>
              <td className={position.unrealizedPnl >= 0 ? 'positive' : 'negative'}>{money(position.unrealizedPnl, locale)}</td>
            </tr>)}</tbody>
          </table></div> : <p className="paper-empty">{t('没有模拟持仓。出现可执行的预判后，下一根K线开盘才会尝试开仓。', 'No simulated position. An actionable forecast is filled at the next bar’s open.')}</p>}
        </div>
        <div>
          <h3>{t('最近事件', 'Recent events')}</h3>
          {snapshot.events.length ? <ul className="paper-events">{snapshot.events.slice(0, 8).map((event, index) => <li key={`${event.at}-${event.code}-${index}`}>
            <time dateTime={new Date(event.at * 1000).toISOString()}>{clock(event.at, locale)}</time>
            <span>{event.symbol}</span>
            <b>{t(events[event.code]?.[0] ?? event.code, events[event.code]?.[1] ?? event.code)}</b>
          </li>)}</ul> : <p className="paper-empty">{t('还没有模拟事件。', 'No simulated events yet.')}</p>}
        </div>
      </div>
      <h3>{t('已平仓', 'Closed trades')} <span>{snapshot.closedCount}</span></h3>
      {snapshot.closedTrades.length ? <div className="paper-table-wrap" tabIndex={0}><table className="paper-table">
        <thead><tr><th>{t('标的', 'Symbol')}</th><th>{t('方向', 'Side')}</th><th>{t('入场', 'Entry')}</th><th>{t('出场', 'Exit')}</th><th>{t('费用', 'Fees')}</th><th>{t('盈亏', 'P&L')}</th><th>R</th><th>{t('原因', 'Reason')}</th></tr></thead>
        <tbody>{snapshot.closedTrades.map(trade => <tr key={`${trade.id}-${trade.exitAt}`}>
          <td>{trade.symbol} <small>{trade.interval}</small></td>
          <td className={trade.side === 'long' ? 'positive' : 'negative'}>{trade.side === 'long' ? t('多', 'Long') : t('空', 'Short')}</td>
          <td>{price(trade.entryPrice, locale)}<small>{clock(trade.entryAt, locale)}</small></td>
          <td>{price(trade.exitPrice, locale)}<small>{clock(trade.exitAt, locale)}</small></td>
          <td>{money(trade.fees, locale)}</td>
          <td className={trade.pnl >= 0 ? 'positive' : 'negative'}>{money(trade.pnl, locale)}</td>
          <td>{trade.rMultiple === null ? '—' : trade.rMultiple.toFixed(2)}</td>
          <td>{t(exits[trade.exitReason]?.[0] ?? trade.exitReason, exits[trade.exitReason]?.[1] ?? trade.exitReason)}</td>
        </tr>)}</tbody>
      </table></div> : <p className="paper-empty">{t('平仓后会留在这里，包含价格、时间和 R 倍数。', 'Closed trades keep price, time, and the R multiple.')}</p>}
    </>}
  </section>;
}
