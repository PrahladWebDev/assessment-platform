const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

before(h.start);
after(h.stop);

test('the sample CSV imports, and an Excel export of the bank imports back unchanged', async () => {
  const Question = require('../src/models/Question');
  const { previewImport, questionToRow, exportToXlsxBuffer, exportToCsvBuffer } = require('../src/services/bulkImportService');

  const csv = fs.readFileSync(path.join(__dirname, '../sample-data/questions-import-template.csv'));
  const sample = await previewImport(csv, 'questions.csv');
  assert.ok(sample.summary.total > 0);
  assert.equal(sample.summary.invalid, 0, JSON.stringify(sample.rows.map((r) => r.errors)));

  const questions = sample.rows.map((r) => new Question(r.data));
  for (const [buffer, name] of [[exportToXlsxBuffer(questions), 'q.xlsx'], [exportToCsvBuffer(questions), 'q.csv']]) {
    const back = await previewImport(buffer, name);
    assert.deepEqual(back.rows.map((r) => questionToRow(new Question(r.data))), questions.map(questionToRow), name);
  }
});
