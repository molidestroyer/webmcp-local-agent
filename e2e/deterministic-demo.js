'use strict';

/**
 * End-to-end verification of the complete deterministic 0-AI pipeline:
 *   1. Starts a local static server for `demo/`.
 *   2. Compiles a simulated AI execution trace with `lib/trace-exporter.js`
 *      into a RecordedWebMCPExecution (v1.0.0) JSON artifact.
 *   3. Generates a runnable Playwright spec via `lib/playwright-generator.js`.
 *   4. Executes the compiled recording against the REAL `demo/webmcp-demo.html`
 *      (imperative JS tools) and `demo/webmcp-form-demo.html` (declarative `<form toolname>`)
 *      in headless Chromium using `lib/deterministic-runner.js` + `e2e/helpers/webmcp-harness.js`
 *      with ZERO LLM calls, ZERO Ollama, and ZERO Chrome extension loaded.
 *
 * Run: node e2e/deterministic-demo.js
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const { chromium } = require('playwright');

const TE = require('../lib/trace-exporter.js');
const DRN = require('../lib/deterministic-runner.js');
const PWG = require('../lib/playwright-generator.js');
const { createWebMcpHarness } = require('./helpers/webmcp-harness.js');

const DEMO_DIR = path.resolve(__dirname, '..', 'demo');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const clean = (req.url || '/').split('?')[0].replace(/^\/+/, '') || 'index.html';
      const file = path.join(DEMO_DIR, clean);
      if (!file.startsWith(DEMO_DIR) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

(async () => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await chromium.launch({ headless: true });

  try {
    // --- Scenario 1: Imperative WebMCP tools (demo/webmcp-demo.html) ----------
    const page1 = await browser.newPage();
    const consoleErrors1 = [];
    page1.on('pageerror', (err) => consoleErrors1.push({ level: 'error', text: err.message }));
    page1.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors1.push({ level: 'error', text: msg.text() });
    });

    const mcp1 = createWebMcpHarness(page1, { installPolyfill: true });
    const todoUrl = `${baseUrl}/webmcp-demo.html`;

    // Compile a recorded AI trace (including a pruned `wait` and recovered failure!)
    const todoRecording = TE.compileExecutionToRecording({
      turn: {
        mode: 'ai',
        initialUrl: todoUrl,
        verdict: 'ok "Done"',
        toolCalls: [
          { name: 'add-todo', ok: false, args: {}, output: 'Error: The todo text is missing.' },
          { name: 'wait', ok: true, args: { seconds: 2 }, output: 'Waited 2s' },
          {
            name: 'add-todo',
            ok: true,
            ms: 25,
            args: { text: 'Deterministic milk purchase' },
            output: JSON.stringify({ content: [{ type: 'text', text: 'Todo #3 added: Deterministic milk purchase' }] }),
            meta: { toolType: 'javascript', urlBefore: todoUrl, urlAfter: todoUrl },
          },
          {
            name: 'complete-todo',
            ok: true,
            ms: 15,
            args: { id: 3 },
            output: JSON.stringify({ content: [{ type: 'text', text: 'Todo #3 marked as done.' }] }),
            meta: { toolType: 'javascript', urlBefore: todoUrl, urlAfter: todoUrl },
          },
          {
            name: 'list-todos',
            ok: true,
            ms: 10,
            args: {},
            output: JSON.stringify({ content: [{ type: 'text', text: '#3 [done] Deterministic milk purchase' }] }),
            meta: { toolType: 'javascript', urlBefore: todoUrl, urlAfter: todoUrl },
          },
        ],
      },
      testCase: {
        suiteId: 'demo',
        id: 'TC-TODO-01',
        title: 'Add, complete and verify todo on webmcp-demo',
        expectedResult: 'Todo #3 appears as done with zero console errors',
      },
    });

    assert.strictEqual(todoRecording.steps.length, 3, 'failed retry + wait call must be pruned');
    const generatedSpec = PWG.generatePlaywrightSpec(todoRecording);
    assert.ok(generatedSpec.includes("await mcp.waitForTool('add-todo');"));
    assert.ok(generatedSpec.includes("await mcp.waitForTool('complete-todo');"));
    assert.ok(generatedSpec.includes("await mcp.waitForTool('list-todos');"));
    assert.ok(!generatedSpec.includes('waitForTimeout'));

    const bridge1 = {
      getTabUrl: async () => page1.url(),
      navigate: async (u) => { await page1.goto(u); },
      listTools: () => mcp1.listTools(),
      executeTool: async ({ name, args, submitForms }) => {
        const res = await mcp1.callTool(name, args, { submitForms });
        return { result: res.data, error: res.isError ? res.raw : null, meta: res.meta };
      },
      getDomSummary: async () => page1.evaluate(() => ({
        url: location.href,
        title: document.title,
        headings: [...document.querySelectorAll('h1, h2')].map((el) => el.textContent.trim()).filter(Boolean),
        alerts: [],
        textSnippet: (document.body.innerText || '').slice(0, 600),
      })),
      getConsoleErrors: async () => consoleErrors1,
    };

    const run1 = await DRN.runDeterministicRecording({
      recording: todoRecording,
      bridge: bridge1,
      options: { resetUrl: true },
    });

    assert.strictEqual(run1.ok, true, 'Imperative 0-AI replay must pass: ' + JSON.stringify(run1.assertionResults));
    assert.ok(JSON.stringify(run1.stepResults[2]).includes('[done] Deterministic milk purchase'));
    console.log('PASS Scenario 1: Imperative WebMCP 0-AI replay on demo/webmcp-demo.html (' + run1.durationMs + 'ms, 0 LLM tokens)');

    // --- Scenario 2: Declarative <form toolname> (demo/webmcp-form-demo.html) -
    const page2 = await browser.newPage();
    const consoleErrors2 = [];
    page2.on('pageerror', (err) => consoleErrors2.push({ level: 'error', text: err.message }));
    page2.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors2.push({ level: 'error', text: msg.text() });
    });

    const mcp2 = createWebMcpHarness(page2, { installPolyfill: true });
    const formUrl = `${baseUrl}/webmcp-form-demo.html`;
    await page2.goto(formUrl);
    const formTools = await mcp2.listTools();
    assert.ok(formTools.length > 0, 'webmcp-form-demo.html should expose at least one declarative form tool');
    const firstFormTool = formTools.find((t) => t.registration === 'declarative') || formTools[0];
    await mcp2.waitForTool(firstFormTool.name);
    const formRes = await mcp2.callTool(firstFormTool.name, { name: 'QA Bot', email: 'qa@example.test' }, { submitForms: true });
    assert.strictEqual(formRes.isError, false, 'Declarative form tool call must succeed');
    assert.strictEqual(formRes.meta.toolType, 'declarative');
    assert.strictEqual(consoleErrors2.length, 0);
    console.log(`PASS Scenario 2: Declarative <form toolname="${firstFormTool.name}"> executed deterministically (${formRes.meta.durationMs}ms, 0 LLM tokens)`);
  } finally {
    await browser.close();
    server.close();
  }
})().catch((err) => {
  console.error('E2E DETERMINISTIC DEMO FAILED:', err);
  process.exit(1);
});
