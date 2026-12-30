/* A small Markdown renderer for copilot replies: headings, paragraphs, lists, tables, code, bold, italics, links.
 * It builds React elements (never innerHTML), so model output cannot inject markup or script. */
import { Fragment, type ReactNode } from 'react';

function inline(text: string, key = 0): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0, m: RegExpExecArray | null, k = key;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (m[1]) out.push(<code key={k++}>{t.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k++}>{inline(t.slice(2, -2), k * 100)}</strong>);
    else if (m[3]) {
      // underscores inside identifiers (share_A) are not emphasis
      if (t[0] === '_' && /\w/.test(text[m.index - 1] || '')) out.push(t);
      else out.push(<em key={k++}>{inline(t.slice(1, -1), k * 100)}</em>);
    } else if (m[4]) {
      const [, label, href] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t)!;
      out.push(/^https?:\/\//.test(href) ? <a key={k++} href={href} target="_blank" rel="noreferrer noopener">{label}</a> : label);
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
const isSep = (row: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(row);
const listItem = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0, k = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim() || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { i++; continue; }
    if (/^\s*```/.test(l)) {
      const body: string[] = []; i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++; blocks.push(<pre key={k++}><code>{body.join('\n')}</code></pre>); continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) { const lvl = Math.min(h[1].length + 2, 6); const H = `h${lvl}` as 'h3'; blocks.push(<H key={k++}>{inline(h[2].replace(/#+\s*$/, ''))}</H>); i++; continue; }
    // a bold-only line works as a heading too ("**Proposed**")
    const bh = /^\s*\*\*([^*]+)\*\*:?\s*$/.exec(l);
    if (bh) { blocks.push(<h4 key={k++}>{bh[1]}</h4>); i++; continue; }
    if (l.includes('|') && i + 1 < lines.length && isSep(lines[i + 1])) {
      const head = cells(l), rows: string[][] = []; i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      const num = head.map((_, c) => rows.length > 0 && rows.every(r => /^[\s$€£¥+\-−–~≈<>]*[\d.,]+\s*[%kKMBx×]*\s*$/.test(r[c] || '') || !(r[c] || '').trim()));
      blocks.push(<div className="md-table" key={k++}><table><thead><tr>{head.map((c, j) => <th key={j} className={num[j] ? 'num' : undefined}>{inline(c)}</th>)}</tr></thead>
        <tbody>{rows.map((r, ri) => <tr key={ri}>{head.map((_, j) => <td key={j} className={num[j] ? 'num' : undefined}>{inline(r[j] || '')}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    if (listItem.test(l)) {
      const ordered = /^\s*\d/.test(l), items: { indent: number; text: string }[] = [];
      while (i < lines.length) {
        const m = listItem.exec(lines[i]);
        if (m) { items.push({ indent: m[1].length, text: m[3] }); i++; continue; }
        if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) { items[items.length - 1].text += ' ' + lines[i].trim(); i++; continue; }
        break;
      }
      const base = Math.min(...items.map(x => x.indent));
      const L = ordered ? 'ol' : 'ul';
      const tree: { text: string; sub: string[] }[] = [];
      for (const it of items) { if (it.indent > base && tree.length) tree[tree.length - 1].sub.push(it.text); else tree.push({ text: it.text, sub: [] }); }
      blocks.push(<L key={k++}>{tree.map((t, j) => <li key={j}>{inline(t.text)}{t.sub.length ? <ul>{t.sub.map((s, si) => <li key={si}>{inline(s)}</li>)}</ul> : null}</li>)}</L>);
      continue;
    }
    if (/^\s*>/.test(l)) {
      const q: string[] = []; while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push(<blockquote key={k++}>{inline(q.join(' '))}</blockquote>); continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !listItem.test(lines[i]) && !/^(#{1,6})\s/.test(lines[i]) && !/^\s*```/.test(lines[i]) && !/^\s*>/.test(lines[i]) && !(lines[i].includes('|') && i + 1 < lines.length && isSep(lines[i + 1]))) para.push(lines[i++]);
    blocks.push(<p key={k++}>{para.map((p, j) => <Fragment key={j}>{j > 0 && <br />}{inline(p)}</Fragment>)}</p>);
  }
  return <div className="md">{blocks}</div>;
}
