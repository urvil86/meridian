import { Link } from 'react-router-dom';
import { pick } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { PageHead, Pill } from '../components/ui';
import { VerifyMark } from './common';

const META: [string, string][] = [['brand', 'Brand'], ['generic', 'Molecule / generic name'], ['code', 'Asset code'], ['therapyArea', 'Therapy area'], ['indication', 'Indication'], ['moa', 'Mechanism / platform'], ['lifecycle', 'Lifecycle stage'], ['archetype', 'Model archetype']];

export default function Setup() {
  const { model, edit, issues, id } = useWS();
  // only what this page controls; assumption and flow checks show on their own pages
  const mine = issues.filter(i => /^(timeline|markets|channels|scenarios|currency|model)\b/.test(i.where));
  const gaps = model.markets.map(g => ({ g, n: Object.values(model.drivers).filter(d => d.kind !== 'date' && pick(d.value as never, g.id) == null).length })).filter(x => x.n > 0);
  const { can } = useSession();
  const ro = !can('flow'), roMeta = !can('inputs');
  const tpp = (model.meta.tpp as [string, string][] | undefined) || [];
  const L = ({ k, children }: { k: string; children: React.ReactNode }) => <span className="lbl-row"><span>{children}</span><VerifyMark k={k} /></span>;
  return <>
    <PageHead title="Setup" lede="What is being forecast, where, over what horizon and in which units. Market and timeline changes re-run the whole flow." />
    {mine.length > 0 && <div className="card mb16" style={{ marginBottom: 16 }}>
      <h3>Model checks</h3>
      <div className="stack mt8">{mine.slice(0, 12).map((i, k) => <div key={k} className="row small"><Pill tone={i.level === 'error' ? 'bad' : 'warn'}>{i.level}</Pill><span>{i.message}</span></div>)}</div>
    </div>}
    <div className="cols-auto">
      <div className="card"><h2>Product</h2>
        <fieldset disabled={roMeta} style={{ border: 0, padding: 0, margin: 0 }}>
          <label className="f mt16"><L k="name">Forecast name</L><input className="inp" value={model.name} onChange={e => edit(m => { m.name = e.target.value; })} /></label>
          <div className="fields mt8">{META.map(([k, l]) => <label key={k} className="f"><L k={'meta.' + k}>{l}</L><input className="inp" value={String(model.meta[k] ?? '')} onChange={e => edit(m => { m.meta[k] = e.target.value; })} /></label>)}</div>
          <div className="row between mt16"><h3>Target product profile</h3><VerifyMark k="meta.tpp" /></div>
          <div className="stack mt8">{tpp.map(([k, v], i) => <div key={i} className="tpprow">
            <input className="inp sm" value={k} onChange={e => edit(m => { (m.meta.tpp as string[][])[i][0] = e.target.value; })} />
            <input className="inp sm" value={v} onChange={e => edit(m => { (m.meta.tpp as string[][])[i][1] = e.target.value; })} />
            <button className="btn sm ghost danger" onClick={() => edit(m => { (m.meta.tpp as string[][]).splice(i, 1); })}>✕</button></div>)}
            <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => edit(m => { m.meta.tpp = [...((m.meta.tpp as string[][]) || []), ['Attribute', '']]; })}>Add attribute</button></div>
        </fieldset>
      </div>
      <div className="stack gap16">
        <div className="card"><h2>Horizon & units</h2>
          <fieldset disabled={ro} style={{ border: 0, padding: 0, margin: 0 }}>
            <div className="fields mt16" style={{ '--fmin': '140px' } as React.CSSProperties}>
              <label className="f"><L k="timeline.start">Start month</L><input className="inp" placeholder="YYYY-MM" value={model.timeline.start} onChange={e => edit(m => { m.timeline.start = e.target.value; })} /></label>
              <label className="f"><L k="timeline.end">End month</L><input className="inp" placeholder="YYYY-MM" value={model.timeline.end} onChange={e => edit(m => { m.timeline.end = e.target.value; })} /></label>
              <label className="f"><L k="timeline.yearStartMonth">Year starts in</L><select className="inp" value={model.timeline.yearStartMonth || 1} onChange={e => edit(m => { m.timeline.yearStartMonth = Number(e.target.value); })}>{['January (calendar)', 'February', 'March', 'April (fiscal)', 'May', 'June', 'July (season)', 'August', 'September', 'October', 'November', 'December'].map((n, i) => <option key={i} value={i + 1}>{n}</option>)}</select></label>
              <label className="f"><L k="currency">Currency</L><select className="inp" value={model.currency} onChange={e => edit(m => { m.currency = e.target.value; })}>{['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CNY'].map(c => <option key={c}>{c}</option>)}</select></label>
              <label className="f"><L k="volumeUnit">Volume unit</L><input className="inp" value={model.volumeUnit} onChange={e => edit(m => { m.volumeUnit = e.target.value; })} /></label>
            </div>
            <div className="tiny muted mt8">The years summed for cumulative net are set on the Forecast step.</div>
          </fieldset>
        </div>
        <div className="card"><div className="row between"><h2>Markets</h2><VerifyMark k="markets" /></div><p className="small muted">Assumptions keep a value per market; a market without a launch date produces nothing.</p>
          <fieldset disabled={ro} style={{ border: 0, padding: 0, margin: 0 }}>
            <div className="stack mt8">{model.markets.map((g, i) => <div key={i} className="mrow">
              <input className="inp sm mono" value={g.id} onChange={e => edit(m => { m.markets[i].id = e.target.value.replace(/\s/g, ''); })} />
              <input className="inp sm" value={g.name} onChange={e => edit(m => { m.markets[i].name = e.target.value; })} />
              <input className="inp sm" placeholder="Note, e.g. countries" title="Note, e.g. the countries it covers" value={g.note || ''} onChange={e => edit(m => { m.markets[i].note = e.target.value; })} />
              <button className="btn sm ghost danger" disabled={model.markets.length < 2} onClick={() => edit(m => { m.markets.splice(i, 1); })}>✕</button></div>)}
              <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => edit(m => { m.markets.push({ id: 'M' + (m.markets.length + 1), name: 'New market' }); })}>Add market</button>
              {gaps.map(({ g, n }) => <div key={g.id} className="small" style={{ color: 'var(--warn)' }}>{g.name}: {n} assumption{n > 1 ? 's have' : ' has'} no value yet (counted as 0) · <Link to={`/f/${id}/flow?missing=${encodeURIComponent(g.id)}`}>Fill in</Link></div>)}</div>
          </fieldset>
        </div>
        <div className="card"><div className="row between"><h2>Channels</h2><VerifyMark k="channels" /></div><p className="small muted">Streams at the end of the flow sell through a channel; each can carry its own price and gross-to-net.</p>
          <fieldset disabled={ro} style={{ border: 0, padding: 0, margin: 0 }}>
            <div className="stack mt8">{model.channels.map((c, i) => <div key={i} className="mrow ch">
              <input className="inp sm mono" value={c.id} onChange={e => edit(m => { m.channels[i].id = e.target.value.replace(/\s/g, ''); })} />
              <input className="inp sm" value={c.name} onChange={e => edit(m => { m.channels[i].name = e.target.value; })} />
              <button className="btn sm ghost danger" onClick={() => edit(m => { m.channels.splice(i, 1); })}>✕</button></div>)}
              <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => edit(m => { m.channels.push({ id: 'c' + (m.channels.length + 1), name: 'New channel' }); })}>Add channel</button></div>
          </fieldset>
        </div>
      </div>
    </div>
  </>;
}
