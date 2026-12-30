import { walkNodes, type FlowNode } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { Kpi, PageHead, Pill } from '../components/ui';
import { BarChart } from '../components/charts';
import { DriverSelect, FactorList, ValueCell, useDriverPerm } from './common';
import { money, num, pct } from '../format';
import { useView } from './common';
import { useState } from 'react';
import { DriverEditor } from './common';

export default function Commercial() {
  const { model, edit, result, cur } = useWS();
  const { can } = useSession();
  const allowed = useDriverPerm();
  const { annual } = useView();
  const [open, setOpen] = useState<string | null>(null);
  const leaves: FlowNode[] = []; walkNodes(model, n => { if (!(n.children && n.children.length) && n.revenue) leaves.push(n); });
  const priceIds = Array.from(new Set(leaves.flatMap(l => [l.revenue!.price, l.revenue!.gtn, l.revenue!.escalation].filter(Boolean) as string[])));
  const sup = model.supply;
  const ro = !can('flow');
  const win = annual.filter(r => r.year >= model.valuation.windowStart && r.year <= model.valuation.windowEnd);
  const sum = (k: 'gross' | 'gtn' | 'returns' | 'net') => win.reduce((s, r) => s + r[k], 0);
  return <>
    <PageHead title="Supply, channel & price" lede="Priced streams at the end of the flow, gross-to-net, and optionally supply capacity, channel inventory and returns between demand and revenue." />
    <div className="grid g4">
      <Kpi label={`Gross sales ${win[0]?.label}–${win[win.length - 1]?.label}`} value={money(sum('gross'), cur)} />
      <Kpi label="Gross-to-net" value={money(sum('gtn'), cur)} delta={pct(sum('gtn') / (sum('gross') || 1)) + ' of gross'} />
      <Kpi label="Returns credit" value={money(sum('returns'), cur)} />
      <Kpi label="Net revenue" value={money(sum('net'), cur)} />
    </div>
    <div className="card mt16"><h2>Priced streams</h2><p className="small muted">Each end of the flow sells at its own price and gross-to-net. Edit the values here or in Assumptions.</p>
      <div className="tbl-wrap mt8"><table className="t"><thead><tr><th>Stream</th><th>Channel</th><th>Assumption</th>{model.markets.map(g => <th key={g.id} className="r">{g.id}</th>)}</tr></thead>
        <tbody>{priceIds.map(id => { const d = model.drivers[id]; if (!d) return null; const users = leaves.filter(l => [l.revenue!.price, l.revenue!.gtn, l.revenue!.escalation].includes(id));
          return <tr key={id}><td className="small">{Array.from(new Set(users.map(u => u.label))).join(', ')}</td><td className="small">{Array.from(new Set(users.map(u => model.channels.find(c => c.id === (u.revenue!.channel || u.channel))?.name || '—'))).join(', ')}</td>
            <td><a href="#" onClick={e => { e.preventDefault(); setOpen(id); }}>{d.label}</a></td>{model.markets.map(g => <td key={g.id} className="r"><ValueCell d={d} market={g.id} disabled={!allowed(d)} /></td>)}</tr>; })}</tbody></table></div>
    </div>
    <div className="grid g2 mt16">
      <div className="card"><div className="row between"><h2>Supply & sell-in</h2>
        <label className="row small"><input type="checkbox" disabled={ro} checked={!!sup?.enabled} onChange={e => edit(m => { m.supply = { recognition: 'sellOut', ...(m.supply || {}), enabled: e.target.checked }; })} />Model supply and channel stock</label></div>
        {!sup?.enabled ? <p className="small muted">Off: revenue is recognised on demand as it occurs (administrations), with no capacity limit.</p> :
          <fieldset disabled={ro} style={{ border: 0, padding: 0, margin: 0 }} className="stack gap16 mt8">
            <div><h3>Yearly capacity (all markets)</h3><FactorList value={sup.capacity || []} disabled={ro} onChange={f => edit(m => { m.supply!.capacity = f; })} /></div>
            <div className="grid g2">
              <label className="f">Channel inventory (weeks of cover)<DriverSelect allowNone value={sup.inventoryWeeks} onChange={v => edit(m => { m.supply!.inventoryWeeks = v; })} /></label>
              <label className="f">Returns (share of shipments)<DriverSelect allowNone value={sup.returnsRate} onChange={v => edit(m => { m.supply!.returnsRate = v; })} /></label>
              <label className="f">Credit on returns<DriverSelect allowNone value={sup.returnsCredit} onChange={v => edit(m => { m.supply!.returnsCredit = v; })} /></label>
              <label className="f">Recognise revenue on<select className="inp sm" value={sup.recognition} onChange={e => edit(m => { m.supply!.recognition = e.target.value as 'sellIn'; })}><option value="sellIn">Shipments (sell-in)</option><option value="sellOut">Administrations (sell-out)</option></select></label>
            </div>
            {result.kpis.constrainedYears.length > 0 ? <div className="banner warn">Demand exceeds capacity in {result.kpis.constrainedYears.join(', ')}: {num(result.kpis.lostUnits)} {model.volumeUnit} lost in the window.</div> : <Pill tone="good">Demand fits within capacity</Pill>}
          </fieldset>}
      </div>
      <div className="card"><h2>Demand, administered and shipped</h2>
        <BarChart fmt="num" labels={annual.map(r => r.label)} sets={[{ label: 'Unconstrained demand', data: annual.map(r => r.demand) }, { label: 'Administered', data: annual.map(r => r.administered) }, { label: 'Shipped', data: annual.map(r => r.shipments) }]} />
        {sup?.enabled && result.capacity.some(c => c > 0) && <div className="tiny muted mt8">Capacity: {result.periods.map((p, i) => `${p.label} ${num(result.capacity[i])}`).slice(3, 9).join(' · ')}…</div>}
      </div>
    </div>
    {Object.keys(result.annualByChannel).filter(k => k !== '_').length > 0 && <div className="card mt16"><h2>Net revenue by channel</h2>
      <BarChart stacked cur={cur} labels={result.periods.map(p => p.label)} sets={Object.entries(result.annualByChannel).map(([k, v]) => ({ label: model.channels.find(c => c.id === k)?.name || 'Unassigned', data: v }))} /></div>}
    {open && <DriverEditor id={open} onClose={() => setOpen(null)} />}
  </>;
}
