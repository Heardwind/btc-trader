#!/usr/bin/env python3
"""
Independent re-implementation of H2 (100-day SMA trend) and H3 (50 % vol target) from the rules in docs/RESEARCH.md §9,
written without reading the TypeScript strategy code paths it checks. Reads raw Binance BTCUSDT 1h candles straight
from Postgres (psql CSV), recomputes each audited daily close's inputs, signal, target BTC share and order, and
compares with docs/baselines/audit-engine.json (what the engine and backtest produced).

Run: python3 -I tools/audit_independent.py docs/baselines/audit-engine.json
"""
import csv, io, json, math, subprocess, sys
from datetime import datetime, timedelta, timezone

H = 3600_000
STEP = 0.00001
FEE = 0.001
SLIP = 0.0003
MIN_NOTIONAL = 5.0

def load():
    sql = "COPY (SELECT (extract(epoch from open_time)*1000)::bigint, open, close FROM candles WHERE venue='binance' AND symbol='BTCUSDT' AND interval='1h' ORDER BY open_time) TO STDOUT WITH CSV"
    out = subprocess.run(['docker', 'compose', 'exec', '-T', 'db', 'psql', '-U', 'trader', '-d', 'trader', '-c', sql], capture_output=True, text=True, check=True).stdout
    return {int(t): (float(o), float(c)) for t, o, c in csv.reader(io.StringIO(out))}

def floor_step(q):
    return math.floor(q / STEP + 1e-9) * STEP

def h2(bars, dc, acct):
    closes = [bars.get(dc - k * 24 * H) for k in range(100)]
    if any(c is None for c in closes):
        return {'valid': False, 'missing': sum(c is None for c in closes)}
    sma = sum(c[1] for c in closes) / 100
    close = bars[dc][1]
    long_ = acct['btc'] * close >= MIN_NOTIONAL
    if not long_ and close > sma: sig, tgt = 'ENTER', 1.0
    elif long_ and close < sma: sig, tgt = 'EXIT', 0.0
    else: sig, tgt = 'NONE', (1.0 if long_ else 0.0)
    return {'valid': True, 'sma': sma, 'close': close, 'signal': sig, 'target': tgt}

def h3(bars, dc, acct):
    rets = []
    for k in range(720):
        b, a = bars.get(dc - k * H), bars.get(dc - (k + 1) * H)
        if b and a: rets.append(math.log(b[1] / a[1]))
    if len(rets) < 700:
        return {'valid': False, 'returns': len(rets)}
    m = sum(rets) / len(rets)
    vol = math.sqrt(sum((r - m) ** 2 for r in rets) / (len(rets) - 1)) * math.sqrt(8760)
    tgt = min(1.0, 0.5 / vol)
    close = bars[dc][1]
    eq = acct['usdt'] + acct['btc'] * close
    cur = acct['btc'] * close / eq
    return {'valid': True, 'vol': vol, 'target': tgt, 'current': cur, 'signal': 'REBALANCE' if abs(tgt - cur) >= 0.10 else 'NONE', 'close': close}

def order(strategy, x, acct, nxt):
    """Expected order and fill at the next open (backtest fill rule)."""
    if not x.get('valid') or x['signal'] == 'NONE' or nxt is None: return None
    close = x['close']
    eq = acct['usdt'] + acct['btc'] * close
    if x['signal'] == 'ENTER': budget = acct['usdt']; side = 'BUY'
    elif x['signal'] == 'EXIT': side = 'SELL'; qty = floor_step(acct['btc'])
    else:
        delta = x['target'] * eq - acct['btc'] * close
        if delta > 0: side, budget = 'BUY', min(acct['usdt'], delta)
        else: side, qty = 'SELL', floor_step(min(-delta / close, acct['btc']))
    if side == 'BUY':
        px = nxt * (1 + SLIP); qty = floor_step(budget / px)
    else:
        px = nxt * (1 - SLIP)
    if qty * px < MIN_NOTIONAL: return {'side': side, 'skipped': 'below 5 USDT'}
    return {'side': side, 'qty': round(qty, 5), 'price': px}

def main():
    eng = json.load(open(sys.argv[1]))
    bars = load()
    ok = True
    print('| Strategy | Daily close | Independent inputs | Independent signal → target | Engine signal → target | Independent order | Engine order / backtest fill | Match |')
    print('|---|---|---|---|---|---|---|---|')
    for r in eng:
        dc = int(datetime.fromisoformat(r['dailyCloseBar'].replace('Z', '+00:00')).timestamp() * 1000)
        if dc not in bars:
            match = not r['present'] and r['fill'] is None
            ok &= match
            print(f"| {r['strategy']} | {r['date']} | 23:00 bar missing in Binance data | no decision | {'no decision' if not r['present'] else r['action']} | — | {r['fill'] or '—'} | {'✓' if match else '✗'} |")
            continue
        acct = r['account']
        f = h2 if r['strategy'].startswith('trend') else h3
        x = f(bars, dc, acct)
        nxt = bars.get(dc + H, (None,))[0]
        o = order(r['strategy'], x, acct, nxt)
        eng_sig = r['signal'] if r['signal'] != 'NONE' else 'NONE'
        if not x['valid']:
            match = r['action'] in ('SKIP', 'HOLD') and r['fill'] is None
            inp = f"invalid ({x.get('missing', x.get('returns'))} {'closes missing' if 'missing' in x else 'returns of 720'})"
            ok &= match
            print(f"| {r['strategy']} | {r['date']} | {inp} | no trade | {r['action']} | — | {r['fill'] or '—'} | {'✓' if match else '✗'} |")
            continue
        fill = r['fill']
        if o is None: match = eng_sig == 'NONE' and fill is None
        elif 'skipped' in o: match = fill is None
        else: match = fill is not None and fill['side'] == o['side'] and abs(fill['qty'] - o['qty']) < 1e-9 and abs(fill['price'] - o['price']) < 1e-6
        if r['strategy'].startswith('vol') and x['valid']:
            match &= abs(r['conditions']['realized_vol']['value'] - x['vol']) < 1e-9 and abs(r['conditions']['target_exposure']['value'] - x['target']) < 1e-9
            inp = f"σ={x['vol']*100:.2f} %, current {x['current']*100:.1f} %"
            eng_t = f"{r['conditions']['target_exposure']['value']*100:.2f} %"
            ind_t = f"{x['target']*100:.2f} %"
        else:
            match &= abs(r['conditions']['sma']['threshold'] - x['sma']) < 1e-6
            inp = f"close {x['close']:,.2f} vs SMA {x['sma']:,.2f}"
            eng_t = f"SMA {r['conditions']['sma']['threshold']:,.2f}"
            ind_t = f"{x['target']*100:.0f} % BTC"
        ok &= match
        fo = '—' if fill is None else f"{fill['side']} {fill['qty']:.5f} @ {fill['price']:,.2f}"
        io_ = '—' if o is None else (o.get('skipped') and f"{o['side']} skipped") or f"{o['side']} {o['qty']:.5f} @ {o['price']:,.2f}"
        print(f"| {r['strategy']} | {r['date']} | {inp} | {x['signal']} → {ind_t} | {eng_sig} ({eng_t}) | {io_} | {fo} | {'✓' if match else '✗'} |")
    print('\nALL MATCH' if ok else '\nMISMATCH FOUND')
    sys.exit(0 if ok else 1)

if __name__ == '__main__':
    main()
