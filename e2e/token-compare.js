'use strict';

/**
 * Compares what two runs of the same scripted scenario sent to the model.
 *
 *   node e2e/token-compare.js before.bodies after.bodies
 *
 * Each file is the `model-calls.ndjson.bodies` that e2e/fake-ollama.js writes: one line per
 * model call with the exact `tools` and `messages` the extension sent. The fake model makes
 * the same calls in both runs, so output is identical and the difference is all input.
 *
 * Tokens are estimated at 4 chars/token (the same estimate as lib/agent-trace.js); the
 * ratio between runs is what matters. "Cached" simulates a prefix cache the way Anthropic
 * models behind Copilot apply it: the prompt is tools, then system, then each message, and a
 * call re-uses every leading block that is byte-identical to the previous call's. The first
 * changed block and everything after it is billed as fresh input.
 */
const fs = require('fs');

const CHARS_PER_TOKEN = 4;
const tok = (chars) => Math.round(chars / CHARS_PER_TOKEN);

function blocksOf(body) {
  const tools = JSON.stringify(body.tools || []);
  return [tools, ...(body.messages || []).map((m) => JSON.stringify(m))];
}

function analyse(file) {
  const calls = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  let prev = null;
  const rows = calls.map((body) => {
    const blocks = blocksOf(body);
    const input = blocks.reduce((n, b) => n + b.length, 0);
    let cached = 0;
    if (prev) {
      for (let i = 0; i < blocks.length && i < prev.length && blocks[i] === prev[i]; i++) cached += blocks[i].length;
    }
    prev = blocks;
    const results = (body.messages || []).filter((m) => m.role === 'tool')
      .reduce((n, m) => n + String(m.content || '').length, 0);
    return { input, cached, results, toolDefs: blocks[0].length };
  });
  const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
  return { calls: rows.length, rows, input: sum('input'), cached: sum('cached'), results: sum('results'), toolDefs: sum('toolDefs') };
}

function pct(before, after) {
  if (!before) return '';
  const d = ((after - before) / before) * 100;
  return (d > 0 ? '+' : '') + d.toFixed(1) + '%';
}

const [a, b] = process.argv.slice(2);
if (!a || !b) { console.error('usage: node e2e/token-compare.js before.bodies after.bodies'); process.exit(2); }
const A = analyse(a);
const B = analyse(b);

const line = (label, x, y) => console.log(
  label.padEnd(34) + String(x).padStart(10) + String(y).padStart(10) + pct(x, y).padStart(9));
console.log(''.padEnd(34) + 'before'.padStart(10) + 'after'.padStart(10) + 'diff'.padStart(9));
line('model calls', A.calls, B.calls);
line('input tokens (est.)', tok(A.input), tok(B.input));
line('  of which cached (simulated)', tok(A.cached), tok(B.cached));
line('  billed as fresh input', tok(A.input - A.cached), tok(B.input - B.cached));
line('  tool results re-sent', tok(A.results), tok(B.results));
line('  tool definitions', tok(A.toolDefs), tok(B.toolDefs));
console.log('\nper call (input / cached), before -> after');
for (let i = 0; i < Math.max(A.calls, B.calls); i++) {
  const x = A.rows[i]; const y = B.rows[i];
  const f = (r) => (r ? `${tok(r.input)} / ${tok(r.cached)}` : '-');
  console.log(`  #${String(i + 1).padEnd(3)} ${f(x).padEnd(16)} -> ${f(y)}`);
}
