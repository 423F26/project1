'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

test('accessible PDF text preserves source characters without repeating overlapping review chunks', () => {
  const source = readFileSync(require.resolve('../public/viewer.js'), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(
    source.slice(
      source.indexOf('function extractedPageText'),
      source.indexOf('async function focusEvidence'),
    ),
    context,
  );
  const text = 'Revenue was 120 million USD. Cash flow fell to 40 million USD.';
  const anchors = [
    { id: 'page-1-0', page: 1, text: text.slice(0, 35) },
    { id: 'page-1-25', page: 1, text: text.slice(25) },
    { id: 'page-2-0', page: 2, text: 'A different page.' },
  ];
  assert.equal(context.extractedPageText(anchors, 1), text);
  assert.equal(context.extractedPageText(anchors, 2), 'A different page.');
  assert.equal(context.extractedPageText(anchors, 3), '');
});

test('PDF and HTML viewers request the report-pinned source bytes', () => {
  const source = readFileSync(require.resolve('../public/viewer.js'), 'utf8'),
    setup = source.slice(0, source.indexOf('let frame')),
    id = 'a'.repeat(64),
    reportId = '12345678-1234-1234-1234-123456789abc',
    sourceHash = 'b'.repeat(64);
  for (const kind of ['pdf', 'html']) {
    const context = vm.createContext({
      pageData: { id, reportId, sourceHash, kind },
      document: { getElementById: () => ({}) },
      location: { search: '' },
      URLSearchParams,
    });
    assert.equal(
      vm.runInContext(`${setup}; source`, context),
      `/documents/${id}/source?report=${reportId}&sourceHash=${sourceHash}`,
    );
  }
});
