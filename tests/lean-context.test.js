'use strict';

const test = require('node:test');
const assert = require('node:assert');
const L = require('../lib/lean-context.js');

test('a JSON result is minified and loses empty values, but keeps false and 0', () => {
  const text = JSON.stringify({
    success: true, count: 0, dirty: false, note: '', tags: [], extra: {}, missing: null,
    view: { fields: [{ name: 'city', value: 'Paris', error: null }], actions: ['save'] },
  }, null, 2);
  assert.strictEqual(L.compactToolResult(text),
    '{"success":true,"count":0,"dirty":false,"view":{"fields":[{"name":"city","value":"Paris"}],"actions":["save"]}}');
});

test('an MCP-style error keeps its "Error: " prefix and is still compacted', () => {
  const out = L.compactToolResult('Error: {\n  "message": "Name is required",\n  "field": null\n}');
  assert.strictEqual(out, 'Error: {"message":"Name is required"}');
});

test('"NOT submitted" survives: the model and the turn report both read it', () => {
  const out = L.compactToolResult(JSON.stringify({ success: true, submitted: false, message: 'Fields filled in but NOT submitted.' }, null, 2));
  assert.match(out, /NOT submitted/);
  assert.match(out, /"submitted":false/);
});

test('plain text is left alone apart from trailing spaces and blank-line runs', () => {
  assert.strictEqual(L.compactToolResult('Saved.   \n\n\n\nNext: edit employee  '), 'Saved.\n\nNext: edit employee');
  assert.strictEqual(L.compactToolResult('[not json'), '[not json');
});

test('a blob field is cut with a marker, never silently', () => {
  const out = L.compactToolResult(JSON.stringify({ html: 'x'.repeat(5000) }), { maxString: 100 });
  assert.ok(out.length < 200);
  assert.match(out, /\[\+4900 chars cut\]/);
});

test('an oversized result is truncated and says so', () => {
  const big = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => ({ id: i, name: 'row ' + i })) });
  const out = L.compactToolResult(big, { maxChars: 1000 });
  assert.ok(out.length < 1200);
  assert.match(out, /result truncated: \d+ more chars not shown/);
});

test('an all-empty JSON object is kept as it was rather than turned into nothing', () => {
  assert.strictEqual(L.compactToolResult('{ "a": null }'), '{"a":null}');
});

test('the same input always yields the same bytes (prefix cache)', () => {
  const text = JSON.stringify({ b: 1, a: [1, 2, { c: '' }] }, null, 2);
  assert.strictEqual(L.compactToolResult(text), L.compactToolResult(text));
});

const read = (signature, count, at, extra = {}) => ({ signature, count, at, url: 'u', ...extra });

test('settler: nothing changes -> returns after the grace period, not before', () => {
  const s = L.createToolSettler({ signature: 'A', count: 3, url: 'u' }, { graceMs: 750 });
  assert.strictEqual(s.observe(read('A', 3, 0)).done, false);
  assert.strictEqual(s.observe(read('A', 3, 500)).done, false);
  assert.deepStrictEqual(s.observe(read('A', 3, 750)), { done: true, reason: 'unchanged' });
});

test('settler: an editor that registers late is waited for, not handed over empty', () => {
  const s = L.createToolSettler({ signature: 'list', count: 4, url: 'u' }, { quietMs: 500, maxMs: 6000 });
  assert.strictEqual(s.observe(read('', 0, 0)).done, false); // old view gone
  assert.strictEqual(s.observe(read('', 0, 250)).done, false);
  assert.strictEqual(s.observe(read('', 0, 1500)).done, false); // still empty: never "settled"
  assert.strictEqual(s.observe(read('editor', 6, 1750)).done, false); // just arrived
  assert.strictEqual(s.observe(read('editor', 6, 2000)).done, false);
  assert.deepStrictEqual(s.observe(read('editor', 6, 2250)), { done: true, reason: 'settled' });
});

test('settler: tools still arriving one by one restart the quiet window', () => {
  const s = L.createToolSettler({ signature: 'A', count: 1, url: 'u' }, { quietMs: 500 });
  s.observe(read('AB', 2, 0));
  s.observe(read('ABC', 3, 400));
  assert.strictEqual(s.observe(read('ABC', 3, 800)).done, false);
  assert.strictEqual(s.observe(read('ABC', 3, 900)).done, true);
});

test('settler: a URL change or a loading tab counts as a view change', () => {
  const byUrl = L.createToolSettler({ signature: 'A', count: 2, url: 'u' }, { quietMs: 500, graceMs: 100 });
  assert.strictEqual(byUrl.observe(read('A', 2, 0, { url: 'v' })).done, false);
  assert.strictEqual(byUrl.observe(read('A', 2, 300, { url: 'v' })).done, false); // past grace, still waits
  assert.strictEqual(byUrl.observe(read('A', 2, 500, { url: 'v' })).reason, 'settled');

  const loading = L.createToolSettler({ signature: 'A', count: 2, url: 'u' }, { quietMs: 100 });
  assert.strictEqual(loading.observe(read('A', 2, 0, { loading: true })).done, false);
  assert.strictEqual(loading.observe(read('A', 2, 2000, { loading: true })).done, false);
  assert.strictEqual(loading.observe(read('A', 2, 2100)).reason, 'settled');
});

test('settler: bounded, whatever the page does', () => {
  const s = L.createToolSettler({ signature: 'A', count: 2, url: 'u' }, { maxMs: 1000 });
  s.observe(read('', 0, 0));
  assert.deepStrictEqual(s.observe(read('', 0, 1000)), { done: true, reason: 'timeout' });
});
