import { useEffect, useMemo, useState } from 'react';
import { walkNodes, tornado, type Model } from '@meridian/engine';
import { Link } from 'react-router-dom';
import type { VerifyEntry } from './common';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { api, type Version } from '../api';
import { Kpi, PageHead, Pill, Seg, Status } from '../components/ui';
import { BarChart, LineChart } from '../components/charts';
import { money, num, pct, signed } from '../format';
import { useView } from './common';

export default function Forecast() {
  const { model, result, cur, id, market, doc, edit, scenarioId, issues, askCopilot } = useWS();
  const { can } = useSession();
  const { annual, series, mk } = useView();
  const [split, setSplit] = useState<'market' | 'root' | 'channel'>('market'), [gran, setGran] = useState<'year' | 'month'>('year');
  const [pub, setPub] = useState<Version | null>(null);
  useEffect(() => { api.get<Version[]>(`/forecasts/${id}/versions`).then(v => setPub(v.find(x => x.status === 'published') || null)).catch(() => {}); }, [id, doc.rev]);
  const k = result.kpis, labels = result.periods.map(p => p.label);
  const rootNames = Object.fromEntries(model.flow.roots.map(r => [r.id, r.notes || r.label]));
  const stack = split === 'market' ? (market === 'ALL' ? result.markets.map(g => ({ label: g, data: result.annualByMarket[g].map(r => r.net) })) : [{ label: market, data: annual.map(r => r.net) }])
    : split === 'root' ? Object.entries(result.annualByRoot).map(([r, v]) => ({ label: rootNames[r] || r, data: v.net }))
      : Object.entries(result.annualByChannel).map(([c, v]) => ({ label: model.channels.find(x => x.id === c)?.name || 'Unassigned', data: v }));
  const patientNodes = useMemo(() => { const ids: string[] = []; walkNodes(model, n => { if ((n.tags || []).includes('patients')) ids.push(n.id); }); return ids; }, [model]);
  const patients = labels.map((_, i) => patientNodes.reduce((s, n) => s + (result.nodeAnnual[n]?.[mk]?.[i] || 0), 0));
  const actualIdx = series.actual.lastIndexOf(true);
  const monthly = result.months.map((_, i) => i);
  const dPub = pub?.kpis ? k.cumNet - pub.kpis.cumNet : null;
  const tor = useMemo(() => { try { return tornado(model, { scenarioId: model.scenarios.some(s => s.id === scenarioId) ? scenarioId : undefined }, 'cumNet', null).rows.slice(0, 5); } catch { return []; } }, [model, scenarioId]);
  const maxSwing = Math.max(1, ...tor.map(r => Math.max(Math.abs(r.low), Math.abs(r.high))));
  const list = checklist(model, issues, result.checks);
  const top = tor[0];
  return <>
    <PageHead title="Forecast" lede={<>{String(model.meta.question || model.meta.description || '')}</>}
      right={<><Seg value={gran} options={[['year', 'Yearly'], ['month', 'Monthly']]} onChange={setGran} /><a className="btn" href={`/api/forecasts/${id}/export.xlsx?scenario=base`}>Export Excel</a></>} />
    <div className="grid g3">
      <Kpi label={`Cumulative net ${k.window.join('–')}`} value={money(k.cumNet, cur)} delta={dPub != null ? `${signed(dPub, cur)} vs published ${pub!.label}` : 'no published version yet'} tone={dPub == null ? '' : dPub >= 0 ? 'up' : 'down'} />
      <Kpi label="Peak net revenue" value={money(k.peakNet, cur)} delta={`in ${k.peakYear ?? '–'}`} />
      <Kpi label={patientNodes.length ? 'Peak patients / people' : `Peak ${model.volumeUnit}`} value={num(patientNodes.length ? Math.max(...patients) : k.peakVolume)} delta={k.constrainedYears.length ? `supply-constrained in ${k.constrainedYears.length} yr` : `risk-adjusted cum. ${money(k.cumNetRA, cur)}`} tone={k.constrainedYears.length ? 'down' : ''} />
    </div>
    <div className="agentbar mt16" role="status" style={{ borderLeftColor: 'var(--accent)' }}>
      <span className="ag-dot" aria-hidden />
      <span className="grow">Net revenue peaks at <b>{money(k.peakNet, cur)}</b> in {k.peakYear ?? '–'}{top ? <> · the biggest swing is <b>{top.label}</b> ({money(Math.min(top.low, top.high), cur)} to {signed(Math.max(top.low, top.high), cur)} on cumulative net)</> : null}{list.some(c => !c.ok) ? <> · <span style={{ color: 'var(--warn)' }}>{list.filter(c => !c.ok).length} thing{list.filter(c => !c.ok).length > 1 ? 's' : ''} to fix before submitting</span></> : null}.</span>
      <button className="btn sm" onClick={() => askCopilot(`Explain what drives this ${model.name} forecast, whether the peak of ${money(k.peakNet, cur)} in ${k.peakYear} is plausible against analogs, and which assumptions I should challenge first.`)}>Ask the Agent</button>
    </div>
    <div className="fgrid mt16"><div>
    {gran === 'year' ? <div className="card">
      <div className="row between"><h2>Net revenue</h2><Seg value={split} options={[['market', 'By market'], ['root', 'By segment'], ['channel', 'By channel']]} onChange={setSplit} /></div>
      <BarChart stacked cur={cur} labels={labels} sets={stack} size="lg" />
    </div> : <div className="card"><h2>Monthly net revenue</h2>
      <LineChart cur={cur} size="lg" labels={result.months} sets={[
        { label: 'Actual', data: monthly.map(i => (series.actual[i] ? series.net[i] : null)), color: 'var(--s3)' },
        { label: 'Forecast', data: monthly.map(i => (i >= actualIdx ? series.net[i] : null)) }]} />
      {actualIdx >= 0 && <div className="tiny muted">Actuals through {result.months[actualIdx]}; after that the plan is re-anchored to actuals and the gap decays.</div>}
    </div>}
    </div><div className="stack gap16">
      <div className="card"><div className="row between"><h2>What moves it</h2><Link to={`/f/${id}/playground`} className="small">Open the playground</Link></div>
        <div className="tiny muted">Cumulative net when each input moves to the ends of its range</div>
        {!tor.length ? <div className="small muted mt8">Mark assumptions as uncertain to see what moves the forecast.</div> : <div className="stack mt8" style={{ gap: 6 }}>{tor.map(r => <div key={r.id} className="small" title={`${r.label}: ${money(r.low, cur)} / ${money(r.high, cur)}`}>
          <div className="row between"><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.label}</span><span className="tiny muted num">±{money(r.swing / 2, cur)}</span></div>
          <div style={{ position: 'relative', height: 8, background: 'var(--surface-2)', borderRadius: 4, marginTop: 3 }}><div style={{ position: 'absolute', left: '50%', top: -2, bottom: -2, width: 1, background: 'var(--line-2)' }} />
            {[r.low, r.high].map((v, i) => <div key={i} style={{ position: 'absolute', top: 0, bottom: 0, borderRadius: 3, background: v < 0 ? 'var(--s4)' : 'var(--accent)', left: v < 0 ? `${50 - (Math.abs(v) / maxSwing) * 50}%` : '50%', width: `${(Math.abs(v) / maxSwing) * 50}%` }} />)}</div></div>)}</div>}
      </div>
      <div className="card"><h2>Before you submit</h2>
        <div className="stack mt8" style={{ gap: 6 }}>{list.map(c => <div key={c.label} className="row small" style={{ alignItems: 'flex-start' }}>
          <span className={'chk' + (c.ok ? ' ok' : '')} aria-hidden>{c.ok ? '✓' : ''}</span>
          <span className="grow">{c.label}{c.to && !c.ok && <> · <Link to={`/f/${id}/${c.to}`}>Open</Link></>}</span></div>)}</div>
      </div>
    </div></div>
    <div className="grid g2 mt16">
      <div className="card"><h2>Volume ({model.volumeUnit})</h2><BarChart fmt="num" labels={labels} sets={[{ label: model.volumeUnit, data: annual.map(r => r.volume), color: 'var(--s2)' }]} size="sm" /></div>
      <div className="card"><h2>{patientNodes.length ? patientNodes.map(n => result.nodeMeta[n]?.label).filter((v, i, a) => a.indexOf(v) === i).join(' / ') : 'Gross to net'}</h2>
        {patientNodes.length ? <BarChart fmt="num" labels={labels} sets={[{ label: 'Patients / people', data: patients, color: 'var(--s5)' }]} size="sm" />
          : <BarChart cur={cur} labels={labels} sets={[{ label: 'Gross', data: annual.map(r => r.gross) }, { label: 'Net', data: annual.map(r => r.net) }]} size="sm" />}</div>
    </div>
    <div className="card flush mt16 tbl-wrap"><table className="t">
      <thead><tr><th>{model.timeline.yearStartMonth && model.timeline.yearStartMonth !== 1 ? 'Season / year' : 'Year'}</th><th className="r">Volume</th><th className="r">Gross</th><th className="r">GTN %</th><th className="r">Returns</th><th className="r">Net revenue</th><th className="r">Risk-adjusted</th><th className="r">Lost to supply</th><th /></tr></thead>
      <tbody>{annual.map(r => <tr key={r.label} className={r.actualMonths === r.months ? 'act' : ''}>
        <td>{r.label}</td><td className="r">{num(r.volume)}</td><td className="r">{money(r.gross, cur)}</td><td className="r">{pct(r.gtnPct)}</td><td className="r">{money(r.returns, cur)}</td>
        <td className="r"><b>{money(r.net, cur)}</b></td><td className="r">{money(r.netRA, cur)}</td><td className="r">{r.lost > 0.5 ? num(r.lost) : '–'}</td>
        <td>{r.actualMonths > 0 && <Pill tone="info">{r.actualMonths === r.months ? 'actual' : `${r.actualMonths} mo actual`}</Pill>}</td></tr>)}</tbody></table></div>
    <details className="card mt16"><summary><b>Cumulative window</b> <span className="small muted">{model.valuation.windowStart}–{model.valuation.windowEnd}</span></summary>
      <fieldset disabled={!can('flow')} style={{ border: 0, padding: 0, margin: 0 }}><div className="grid g4 mt8">
        <label className="f">Years summed for cumulative net<span className="row"><input className="inp num" value={model.valuation.windowStart} onChange={e => edit(m => { m.valuation.windowStart = Number(e.target.value); })} />–<input className="inp num" value={model.valuation.windowEnd} onChange={e => edit(m => { m.valuation.windowEnd = Number(e.target.value); })} /></span></label>
      </div></fieldset>
    </details>
    <div className="card mt16"><h2>Checks on this run</h2>
      <div className="stack mt8">{result.checks.map(c => <div key={c.id} className="row small"><Status s={c.level} /><span>{c.label}</span>{c.detail && <span className="muted tiny">{c.detail}</span>}</div>)}</div>
      <div className="tiny muted mt8">Run <span className="mono">{result.hash}</span> · scenario {result.scenarioId} · deterministic: the same inputs always reproduce these numbers.</div>
    </div>
  </>;
}

/** The short list a reviewer would check first; each item links to the step that fixes it. */
function checklist(model: Model, issues: { level: string }[], checks: { level: string; label: string }[]) {
  const errs = issues.filter(i => i.level === 'error').length;
  const open = Object.values(model.drivers).filter(d => d.status === 'draft' || d.status === 'needs').length;
  const verify = Object.values((model.meta.verify as Record<string, VerifyEntry> | undefined) || {}).filter(v => !v.verifiedBy).length;
  const fails = checks.filter(c => c.level === 'fail').length, warns = checks.filter(c => c.level === 'warn').length;
  const unsourced = Object.values(model.drivers).filter(d => !d.source && d.kind !== 'date').length;
  return [
    { ok: !errs, label: errs ? `${errs} error${errs > 1 ? 's' : ''} in the model` : 'The model has no errors', to: 'flow' },
    { ok: !open, label: open ? `${open} assumption${open > 1 ? 's' : ''} still to review` : 'Every assumption reviewed', to: 'flow' },
    { ok: !verify, label: verify ? `${verify} Agent value${verify > 1 ? 's' : ''} marked Verify` : 'No values waiting to be verified', to: 'setup' },
    { ok: !unsourced, label: unsourced ? `${unsourced} assumption${unsourced > 1 ? 's' : ''} without a source` : 'Every assumption has a source', to: 'flow' },
    { ok: !fails && !warns, label: fails || warns ? `${fails ? fails + ' failed' : ''}${fails && warns ? ', ' : ''}${warns ? warns + ' to review' : ''} in the run checks` : 'Run checks all pass', to: undefined as string | undefined }
  ];
}
