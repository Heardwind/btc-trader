import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  IChartApi,
  ISeriesApi,
  LineSeries,
  LineStyle,
  SeriesMarker,
  Time,
  UTCTimestamp,
} from 'lightweight-charts';
import { useEffect, useRef, useState } from 'react';
import { usd } from './format';

const dark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;
const theme = () =>
  dark()
    ? { bg: '#191919', text: '#9c9c9c', grid: '#262626', bench: '#9c9c9c', up: '#0aac23', down: '#eb6263' }
    : { bg: '#ffffff', text: '#666666', grid: '#f0f0f0', bench: '#8a8a8a', up: '#008a17', down: '#dc3c3d' };

function baseChart(el: HTMLElement, height: number): IChartApi {
  const t = theme();
  return createChart(el, {
    height,
    autoSize: true,
    layout: { background: { type: ColorType.Solid, color: t.bg }, textColor: t.text, fontFamily: 'inherit', attributionLogo: false },
    grid: { vertLines: { visible: false }, horzLines: { color: t.grid } },
    rightPriceScale: { borderVisible: false },
    timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
    crosshair: { horzLine: { labelVisible: true }, vertLine: { labelVisible: true } },
  });
}

const sec = (ms: number) => Math.floor(ms / 1000) as UTCTimestamp;

// ------------------------------------------------------------------ equity vs benchmark

export interface EquitySeries {
  id: string;
  label: string;
  color: string;
  dashed?: boolean;
  points: { t: number; v: number }[];
}

/** Line chart, one y-axis (all series in USDT on the same starting capital), crosshair tooltip. */
export function LinesChart({ series, height = 260, empty }: { series: EquitySeries[]; height?: number; empty?: string }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const lines = useRef<Map<string, ISeriesApi<'Line'>>>(new Map());
  const [tip, setTip] = useState<{ x: number; rows: { label: string; color: string; v: number }[]; t: number } | null>(null);
  const seriesRef = useRef(series);
  seriesRef.current = series;

  useEffect(() => {
    const c = baseChart(el.current!, height);
    // Multi-year series hold thousands of points: allow sub-pixel spacing so fitContent shows the whole range.
    c.timeScale().applyOptions({ minBarSpacing: 0.01 });
    chart.current = c;
    c.subscribeCrosshairMove((p) => {
      if (!p.time || !p.point) return setTip(null);
      const rows = seriesRef.current
        .map((s) => {
          const ls = lines.current.get(s.id);
          const d = ls ? (p.seriesData.get(ls) as { value?: number } | undefined) : undefined;
          return d?.value !== undefined ? { label: s.label, color: s.color, v: d.value } : null;
        })
        .filter((r): r is { label: string; color: string; v: number } => r !== null);
      setTip(rows.length ? { x: p.point.x, rows, t: (p.time as number) * 1000 } : null);
    });
    return () => {
      c.remove();
      chart.current = null;
      lines.current.clear();
    };
  }, [height]);

  useEffect(() => {
    const c = chart.current;
    if (!c) return;
    const keep = new Set(series.map((s) => s.id));
    for (const [id, ls] of lines.current) if (!keep.has(id)) { c.removeSeries(ls); lines.current.delete(id); }
    for (const s of series) {
      let ls = lines.current.get(s.id);
      if (!ls) {
        ls = c.addSeries(LineSeries, { color: s.color, lineWidth: 2, lineStyle: s.dashed ? LineStyle.Dashed : LineStyle.Solid, priceLineVisible: false, lastValueVisible: true, crosshairMarkerRadius: 4 });
        lines.current.set(s.id, ls);
      }
      // dedupe by second and keep ascending order (lightweight-charts requirement)
      const m = new Map<number, number>();
      for (const p of s.points) m.set(sec(p.t), p.v);
      ls.setData([...m.entries()].sort((a, b) => a[0] - b[0]).map(([time, value]) => ({ time: time as UTCTimestamp, value })));
    }
    c.timeScale().fitContent();
  }, [series]);

  const hasData = series.some((s) => s.points.length > 0);
  return (
    <div className="chart-wrap">
      <div className="legend">
        {series.map((s) => (
          <span key={s.id} className="legend-item">
            <i className={s.dashed ? 'swatch dashed' : 'swatch'} style={{ borderColor: s.color, background: s.dashed ? 'transparent' : s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <div ref={el} style={{ height }} />
      {!hasData && <div className="chart-empty">{empty ?? 'No data yet'}</div>}
      {tip && (
        <div className="tooltip" style={{ left: Math.min(tip.x + 14, (el.current?.clientWidth ?? 400) - 220) }}>
          <div className="tooltip-time">{new Date(tip.t).toISOString().slice(0, 16).replace('T', ' ')} UTC</div>
          {tip.rows.map((r) => (
            <div key={r.label} className="tooltip-row">
              <i className="swatch" style={{ background: r.color, borderColor: r.color }} />
              <span>{r.label}</span>
              <b>{usd(r.v)}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ candles + fills

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  forming: boolean;
}

export interface FillMarker {
  id: string;
  side: 'BUY' | 'SELL';
  price: number;
  filled_at: string;
}

export function CandleChart({ candles, fills, onSelect, height = 340 }: { candles: Candle[]; fills: FillMarker[]; onSelect: (id: string | null) => void; height?: number }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markers = useRef<ReturnType<typeof createSeriesMarkers<Time>> | null>(null);
  const fillsRef = useRef(fills);
  fillsRef.current = fills;
  const fitted = useRef(false);

  useEffect(() => {
    const t = theme();
    const c = baseChart(el.current!, height);
    const s = c.addSeries(CandlestickSeries, { upColor: t.up, downColor: t.down, borderVisible: false, wickUpColor: t.up, wickDownColor: t.down, priceLineVisible: true });
    chart.current = c;
    series.current = s;
    markers.current = createSeriesMarkers(s, []);
    // A click selects the fill nearest in time within the clicked hour.
    c.subscribeClick((p) => {
      if (!p.time) return onSelect(null);
      const t0 = (p.time as number) * 1000;
      const hit = fillsRef.current.find((f) => {
        const ft = new Date(f.filled_at).getTime();
        return ft >= t0 && ft < t0 + 3_600_000;
      });
      onSelect(hit ? hit.id : null);
    });
    return () => {
      c.remove();
      fitted.current = false;
    };
  }, [height, onSelect]);

  useEffect(() => {
    if (!series.current) return;
    series.current.setData(candles.map((b) => ({ time: sec(b.t), open: b.o, high: b.h, low: b.l, close: b.c })));
    if (!fitted.current && candles.length) {
      chart.current?.timeScale().setVisibleLogicalRange({ from: candles.length - 120, to: candles.length + 3 });
      fitted.current = true;
    }
  }, [candles]);

  useEffect(() => {
    const t = theme();
    const ms: SeriesMarker<Time>[] = fills
      .map((f) => ({
        time: sec(Math.floor(new Date(f.filled_at).getTime() / 3_600_000) * 3_600_000),
        position: 'atPriceMiddle' as const,
        price: f.price,
        shape: f.side === 'BUY' ? ('arrowUp' as const) : ('arrowDown' as const),
        color: f.side === 'BUY' ? t.up : t.down,
        text: `${f.side === 'BUY' ? 'B' : 'S'} ${usd(f.price, 0)}`,
        size: 1.4,
      }))
      .sort((a, b) => (a.time as number) - (b.time as number));
    markers.current?.setMarkers(ms);
  }, [fills]);

  return <div ref={el} style={{ height }} />;
}
