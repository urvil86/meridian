/* Documents attached to the Agent: text extraction for Word, PowerPoint, CSV and text, storage, and the read tool. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { DatabaseSync } from 'node:sqlite';
import { extractText, initAttachments, saveAttachment, attachmentBrief, attachmentTools } from '../src/attachments.ts';

test('extracts text from a Word document, keeping paragraphs', async () => {
  const z = new JSZip();
  z.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Net price falls to $400</w:t></w:r></w:p><w:p><w:r><w:t>from January 2029 &amp; stays flat.</w:t></w:r></w:p></w:body></w:document>');
  const x = await extractText(await z.generateAsync({ type: 'nodebuffer' }), 'memo.docx');
  assert.equal(x.kind, 'docx');
  assert.match(x.text, /Net price falls to \$400\n+from January 2029 & stays flat\./);
});

test('extracts PowerPoint slides in order', async () => {
  const z = new JSZip();
  z.file('ppt/slides/slide2.xml', '<p:sld><a:p><a:r><a:t>Share 30% by 2030</a:t></a:r></a:p></p:sld>');
  z.file('ppt/slides/slide10.xml', '<p:sld><a:p><a:r><a:t>Appendix</a:t></a:r></a:p></p:sld>');
  z.file('ppt/slides/slide1.xml', '<p:sld><a:p><a:r><a:t>Launch plan</a:t></a:r></a:p></p:sld>');
  const x = await extractText(await z.generateAsync({ type: 'nodebuffer' }), 'deck.pptx');
  assert.equal(x.pages, 3);
  assert.ok(x.text.indexOf('Launch plan') < x.text.indexOf('Share 30%') && x.text.indexOf('Share 30%') < x.text.indexOf('Appendix'));
});

test('stores an attachment, briefs the Agent and reads it in chunks', async () => {
  const db = new DatabaseSync(':memory:');
  initAttachments(db as never);
  const csv = Buffer.from('Market,Year,Price\nUS,2029,400\nUS,2030,410\n');
  const a = await saveAttachment(db as never, 'org', 'f1', 'Tester', 'prices.csv', csv);
  assert.equal(a.kind, 'csv');
  const brief = attachmentBrief(db as never, 'f1', [a.id]);
  assert.match(brief, /prices\.csv/); assert.match(brief, /400/);
  assert.equal(attachmentBrief(db as never, 'other-forecast', [a.id]), '', 'attachments stay with their forecast');
  const [read] = attachmentTools(db as never, 'f1', [a.id]);
  const r = await read.run({ id: a.id, find: '2030' } as never) as { text: string; found?: boolean };
  assert.match(r.text, /2030/);
  await assert.rejects(saveAttachment(db as never, 'org', 'f1', 'Tester', 'empty.txt', Buffer.from('   ')), /No readable text/);
});
