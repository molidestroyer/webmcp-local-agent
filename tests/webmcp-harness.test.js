'use strict';

const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const { INIT_SCRIPT, createWebMcpHarness } = require('../e2e/helpers/webmcp-harness.js');

/** Builds a minimal Playwright-like `page` backed by a real Node vm realm. */
function fakePlaywrightPage() {
  const ctx = {
    window: null,
    document: {
      querySelectorAll: () => [],
    },
    navigator: {},
    Event,
    EventTarget,
    Map,
    Set,
    WeakMap,
    Object,
    Array,
    JSON,
    String,
    Number,
    Boolean,
    Error,
    Promise,
    setTimeout,
  };
  ctx.window = ctx;
  ctx.location = { href: 'https://demo.test/page', origin: 'https://demo.test' };
  vm.createContext(ctx);

  return {
    ctx,
    url: () => ctx.location.href,
    async addInitScript(fn) {
      vm.runInContext(`(${fn.toString()})();`, ctx);
    },
    async evaluate(fn, arg) {
      ctx.__arg = arg;
      const out = await vm.runInContext(`(${fn.toString()})(globalThis.__arg)`, ctx);
      delete ctx.__arg;
      return out;
    },
  };
}

test('createWebMcpHarness polyfills modelContext, waits for tools, and executes imperative tools', async () => {
  const page = fakePlaywrightPage();
  const mcp = createWebMcpHarness(page, { installPolyfill: true });

  // Register a real tool inside the page realm
  await page.evaluate(() => {
    document.modelContext.registerTool({
      name: 'add-todo',
      description: 'Add a todo',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute: ({ text }) => ({ added: true, text }),
    });
  });

  const found = await mcp.waitForTool('add-todo', { timeout: 1000, pollInterval: 10 });
  assert.strictEqual(found.name, 'add-todo');

  const res = await mcp.callTool('add-todo', { text: 'Buy bread' });
  assert.strictEqual(res.isError, false);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(res.data)), { added: true, text: 'Buy bread' });
  assert.strictEqual(res.meta.toolType, 'javascript');
});

test('createWebMcpHarness returns available tools and schemas when a tool is missing (self-healing diagnostics)', async () => {
  const page = fakePlaywrightPage();
  const mcp = createWebMcpHarness(page, { installPolyfill: true });

  await page.evaluate(() => {
    document.modelContext.registerTool({
      name: 'list-todos',
      inputSchema: { type: 'object', properties: {} },
      execute: () => ({ items: [] }),
    });
  });

  const res = await mcp.callTool('deleted-tool', {});
  assert.strictEqual(res.isError, true);
  assert.ok(res.data.availableTools.includes('list-todos'));
  assert.match(res.raw, /list-todos/);
});

test('createWebMcpHarness preserves explicit MCP isError=true and isError=false across content unwrapping', async () => {
  const page = fakePlaywrightPage();
  const mcp = createWebMcpHarness(page, { installPolyfill: true });

  await page.evaluate(() => {
    document.modelContext.registerTool({
      name: 'create-employee',
      execute: () => ({
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ code: 'DUPLICATE_REF', message: 'Employee ref already exists' }) }],
      }),
    });
    document.modelContext.registerTool({
      name: 'audit-report',
      execute: () => ({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ status: 'ok', note: 'Zero ERROR items found' }) }],
      }),
    });
  });

  const dup = await mcp.callTool('create-employee', { ref: 'EMP-1' });
  assert.strictEqual(dup.isError, true, 'must preserve MCP isError=true even without Error:/FAILED text');
  assert.strictEqual(dup.data.code, 'DUPLICATE_REF');

  const ok = await mcp.callTool('audit-report', {});
  assert.strictEqual(ok.isError, false, 'must honor explicit MCP isError=false even if payload mentions ERROR');
  assert.strictEqual(ok.data.status, 'ok');
});

test('createWebMcpHarness retries only platform input-parse errors and never double-executes write errors mentioning JSON', async () => {
  const page = fakePlaywrightPage();
  const mcp = createWebMcpHarness(page, { installPolyfill: false });

  await page.evaluate(() => {
    let stringOnlyCalls = 0;
    let writeCalls = 0;
    window.__counts = () => ({ stringOnlyCalls, writeCalls });
    document.modelContext = {
      getTools: async () => [
        { name: 'needs-json-string', inputSchema: '{}' },
        { name: 'create-payrun', inputSchema: '{}' },
      ],
      executeTool: async (tool, rawArg) => {
        if (tool.name === 'needs-json-string') {
          stringOnlyCalls++;
          if (typeof rawArg !== 'string') throw new TypeError('Failed to parse input string as JSON');
          return { content: [{ type: 'text', text: JSON.stringify({ parsed: JSON.parse(rawArg) }) }] };
        }
        if (tool.name === 'create-payrun') {
          writeCalls++;
          throw new Error('Upstream payroll service returned invalid JSON body');
        }
      },
    };
  });

  // 1. Platform input-parse error retries once with JSON string and caches style
  const r1 = await mcp.callTool('needs-json-string', { a: 1 });
  assert.strictEqual(r1.isError, false);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r1.data)), { parsed: { a: 1 } });

  // Second call uses learned string style directly (no retry needed)
  const r2 = await mcp.callTool('needs-json-string', { a: 2 });
  assert.strictEqual(r2.isError, false);

  // 2. Business error mentioning "JSON" must NOT retry (prevents double write!)
  const w1 = await mcp.callTool('create-payrun', { period: '2026-12' });
  assert.strictEqual(w1.isError, true);

  const counts = await page.evaluate(() => window.__counts());
  assert.strictEqual(counts.stringOnlyCalls, 3, '2 calls on first probe + 1 cached call on second');
  assert.strictEqual(counts.writeCalls, 1, 'write tool must execute at most ONCE on business JSON error');
});
