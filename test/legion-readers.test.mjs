/**
 * Legion's PDF and DOCX readers (extractPdfText, extractDocxText in
 * src/legion/legion-x.mjs), with the readers a user installs today:
 * pdf-parse 2 and mammoth 1, here as devDependencies.
 *
 * Until 17.0.5 the PDF reader called pdf-parse 2 as the function that
 * pdf-parse 1 was, and both readers turned every failure into an empty
 * file in silence: no PDF of a project was ever read. These tests fail on
 * that code.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.LEGION_X_LIBRARY = '1';
const { extractPdfText, extractDocxText } = await import('../src/legion/legion-x.mjs');

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** A one-page PDF with a text line, with a correct cross-reference table. */
function pdfWithText(text) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = `BT /F1 18 Tf 72 700 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

let work;
let said;
let originalError;

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'nha-readers-'));
  said = [];
  originalError = console.error;
  console.error = (...args) => { said.push(args.join(' ')); };
});

afterEach(() => {
  console.error = originalError;
  fs.rmSync(work, { recursive: true, force: true });
});

describe('Legion readers', () => {
  it('reads the text of a PDF with pdf-parse 2', async () => {
    const file = path.join(work, 'fattura.pdf');
    fs.writeFileSync(file, pdfWithText('Fattura numero 4471 Rossi'));
    const text = await extractPdfText(file);
    assert.match(text, /Fattura numero 4471 Rossi/);
    assert.deepEqual(said, []);
  });

  it('reads the text of a DOCX with mammoth', async () => {
    const text = await extractDocxText(path.join(FIXTURES, 'legion-reader-sample.docx'));
    assert.match(text, /Fattura numero 4471 del cliente Rossi/);
    assert.deepEqual(said, []);
  });

  it('says why a broken PDF is not read, instead of an empty file in silence', async () => {
    const file = path.join(work, 'rotto.pdf');
    fs.writeFileSync(file, 'this is not a pdf');
    assert.equal(await extractPdfText(file), '');
    assert.equal(said.length, 1, JSON.stringify(said));
    assert.match(said[0], /rotto\.pdf: PDF not read \(/);
  });

  it('says why a broken DOCX is not read', async () => {
    const file = path.join(work, 'rotto.docx');
    fs.writeFileSync(file, 'this is not a docx');
    assert.equal(await extractDocxText(file), '');
    assert.equal(said.length, 1, JSON.stringify(said));
    assert.match(said[0], /rotto\.docx: DOCX not read \(/);
  });
});
