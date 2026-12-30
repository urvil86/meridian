import { Chart as ChartJS, CategoryScale, LinearScale, BarElement, LineElement, PointElement, Filler, Tooltip, Legend, type ChartOptions, type ChartData } from 'chart.js';
import { Bar, Line } from 'react-chartjs-2';
import { money, num } from '../format';

ChartJS.register(CategoryScale, LinearScale, BarElement, LineElement, PointElement, Filler, Tooltip, Legend);

const css = (v: string) => getComputedStyle(document.documentElement).getPropertyValue(v).trim() || '#888';
const col = (c?: string) => (c && c.startsWith('var(') ? css(c.slice(4, -1)) : c);
export const SERIES = () => ['--s1', '--s2', '--s3', '--s5', '--s4', '--s6'].map(css);
const base = (fmt: (v: number) => string, stacked = false): ChartOptions<'bar' | 'line'> => ({
  responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
  plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, boxHeight: 10, color: css('--ink-2'), font: { family: 'Inter', size: 12 } } },
    tooltip: { callbacks: { label: c => `${c.dataset.label}: ${fmt(c.parsed.y ?? 0)}` } } },
  scales: {
    x: { stacked, grid: { display: false }, ticks: { color: css('--ink-3'), font: { size: 11 }, maxRotation: 0, autoSkip: true } },
    y: { stacked, grid: { color: css('--line') }, border: { display: false }, ticks: { color: css('--ink-3'), font: { size: 11 }, callback: v => fmt(Number(v)) } }
  }
});
export type Fmt = 'money' | 'num' | 'pct';
const F = (f: Fmt, cur: string) => (f === 'money' ? (v: number) => money(v, cur) : f === 'pct' ? (v: number) => `${(v * 100).toFixed(Math.abs(v) < 0.1 ? 1 : 0)}%` : (v: number) => num(v));

export function BarChart({ labels, sets, stacked, fmt = 'money', cur = 'USD', size = '' }: { labels: string[]; sets: { label: string; data: number[]; color?: string }[]; stacked?: boolean; fmt?: Fmt; cur?: string; size?: '' | 'sm' | 'lg' }) {
  const S = SERIES();
  const data: ChartData<'bar'> = { labels, datasets: sets.map((s, i) => ({ label: s.label, data: s.data, backgroundColor: col(s.color) || S[i % S.length], borderRadius: 3, maxBarThickness: 38 })) };
  return <div className={'chartbox ' + size}><Bar data={data} options={base(F(fmt, cur), stacked) as ChartOptions<'bar'>} /></div>;
}
export function LineChart({ labels, sets, fmt = 'money', cur = 'USD', size = '', band }: { labels: string[]; sets: { label: string; data: (number | null)[]; color?: string; dashed?: boolean; fill?: boolean }[]; fmt?: Fmt; cur?: string; size?: '' | 'sm' | 'lg'; band?: { lo: number[]; hi: number[]; label: string } }) {
  const S = SERIES();
  const ds: ChartData<'line'>['datasets'] = sets.map((s, i) => ({ label: s.label, data: s.data, borderColor: col(s.color) || S[i % S.length], backgroundColor: col(s.color) || S[i % S.length], borderWidth: 2, pointRadius: 0, tension: 0.25, borderDash: s.dashed ? [5, 4] : undefined, spanGaps: false, fill: s.fill ? 'origin' : false }));
  if (band) {
    ds.push({ label: band.label + ' P90', data: band.hi, borderColor: 'transparent', backgroundColor: css('--sky') + '30', pointRadius: 0, fill: '+1' });
    ds.push({ label: band.label + ' P10', data: band.lo, borderColor: 'transparent', backgroundColor: 'transparent', pointRadius: 0, fill: false });
  }
  return <div className={'chartbox ' + size}><Line data={{ labels, datasets: ds }} options={base(F(fmt, cur)) as ChartOptions<'line'>} /></div>;
}
