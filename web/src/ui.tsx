import { Condition } from './api';
import { ACTION_META, btc, fmtCondValue, hours, pct, signedUsd, usd } from './format';

/* Shared by the Spot and Live tabs. */

export function ConditionList({ conditions }: { conditions: Condition[] }) {
  if (!conditions.length) return null;
  return (
    <table className="conds">
      <thead>
        <tr>
          <th></th>
          <th>Condition</th>
          <th className="num">Current</th>
          <th className="num">Threshold</th>
        </tr>
      </thead>
      <tbody>
        {conditions.map((c) => (
          <tr key={c.key}>
            <td>{c.met === null ? <span className="c-unk" title="input unavailable">?</span> : c.met ? <span className="c-yes">✓</span> : <span className="c-no">✗</span>}</td>
            <td>
              {c.label} <span className="muted small">({c.role === 'filter' ? 'filter' : c.role})</span>
            </td>
            <td className="num">{fmtCondValue(c.value, c.unit)}</td>
            <td className="num">
              {c.op !== 'info' ? c.op : ''} {fmtCondValue(c.threshold, c.unit)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ActionTag({ action }: { action: string }) {
  const m = ACTION_META[action] ?? { label: action, icon: '•', cls: 'a-neutral' };
  return (
    <span className={`tag ${m.cls}`}>
      <span aria-hidden>{m.icon}</span> {m.label}
    </span>
  );
}


export interface LadderView {
  reference: number | null;
  referenceFrozen: boolean;
  lotUsdt: number;
  levels: { level: number; price: number; armed: boolean; openLotId: string | null }[];
  nextBuy: { level: number; price: number; distancePct: number | null } | null;
  lots: {
    id: string; level: number; entryTime: number; entryPrice: number; qty: number; cost: number; ageHours: number;
    marketValue: number | null; unrealizedPnl: number | null; unrealizedPnlPct: number | null;
    targetPct: number; targetPrice: number; nextTargetChange: { inHours: number; targetPct: number } | null;
  }[];
}

/** Paper view of a lot ladder: every open lot on its own, the levels, and the next eligible buy. */
export function LadderPanel({ l, stale }: { l: LadderView; stale?: boolean }) {
  const totalU = l.lots.reduce((a, x) => a + (x.unrealizedPnl ?? 0), 0);
  return (
    <div className="position">
      <div className="position-title">
        {l.lots.length ? `${l.lots.length} open lot(s), ${usd(l.lots.reduce((a, x) => a + x.cost, 0))} USDT deployed` : 'No open lots'}
        {stale && <span className="badge serious"> ⚠ mark price stale</span>}
      </div>
      {l.lots.length > 0 && (
        <table className="data small">
          <thead>
            <tr><th>Lot</th><th className="num">Entry</th><th className="num">BTC</th><th className="num">Cost</th><th className="num">Value now</th><th className="num">P&amp;L now</th><th className="num">Age</th><th className="num">Exit target</th></tr>
          </thead>
          <tbody>
            {l.lots.map((x) => (
              <tr key={x.id}>
                <td>L{x.level} <span className="muted small">#{x.id}</span></td>
                <td className="num">{usd(x.entryPrice)}</td>
                <td className="num">{btc(x.qty)}</td>
                <td className="num">{usd(x.cost)}</td>
                <td className="num">{usd(x.marketValue)}</td>
                <td className={`num ${(x.unrealizedPnl ?? 0) < 0 ? 'neg' : 'pos'}`}>{signedUsd(x.unrealizedPnl)} <span className="small">({pct(x.unrealizedPnlPct, 2, true)})</span></td>
                <td className="num">{hours(x.ageHours)}</td>
                <td className="num">
                  {usd(x.targetPrice, 0)} <span className="muted small">({pct(x.targetPct, 0)} net)</span>
                  {x.nextTargetChange && <div className="muted small">→ {pct(x.nextTargetChange.targetPct, 0)} in {hours(x.nextTargetChange.inHours)}</div>}
                </td>
              </tr>
            ))}
            <tr className="bench-row"><td colSpan={5}>Open lots, unrealized (included in total equity)</td><td className={`num ${totalU < 0 ? 'neg' : ''}`}>{signedUsd(totalU)}</td><td></td><td></td></tr>
          </tbody>
        </table>
      )}
      <div className="pos-grid" style={{ marginTop: 8 }}>
        <span>Reference R</span><b>{usd(l.reference, 0)} <small className="muted">{l.referenceFrozen ? 'frozen while lots are open' : '72h high close, trailing while flat'}</small></b>
        <span>Levels</span>
        <b>
          {l.levels.map((v) => (
            <span key={v.level} className="lvl">
              L{v.level} {usd(v.price, 0)} <small className="muted">{v.openLotId ? 'lot open' : v.armed ? 'armed' : 'waiting for a close above'}</small>
            </span>
          ))}
        </b>
        <span>Next eligible buy</span>
        <b>{l.nextBuy ? <>L{l.nextBuy.level} at ≤ {usd(l.nextBuy.price, 0)} <small className="muted">({pct(l.nextBuy.distancePct, 2, true)} from mid), {usd(l.lotUsdt, 0)} USDT</small></> : <span className="muted">none armed below the price</span>}</b>
      </div>
    </div>
  );
}

