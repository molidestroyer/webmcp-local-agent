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
