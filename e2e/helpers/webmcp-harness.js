'use strict';

/**
 * WebMCP Local Agent - e2e/helpers/webmcp-harness.js
 *
 * Standalone, zero-dependency Playwright harness for executing deterministic
 * 0-AI WebMCP tests against real web applications (no Chrome extension, no LLM).
 *
 * Usage in Playwright tests:
 *   const { createWebMcpHarness } = require('./helpers/webmcp-harness');
 *   const mcp = createWebMcpHarness(page);
 *   await page.goto('https://your-app.example');
 *   await mcp.waitForTool('search_hotels');
 *   const res = await mcp.callTool('search_hotels', { city: 'Paris' });
 */

const INIT_SCRIPT = () => {
  if (window.__webmcpPlaywrightHarness__) return;
  window.__webmcpPlaywrightHarness__ = true;

  const store = new Map();

  function installContextOn(target) {
    if (!target || target.modelContext) return;
    const mc = new EventTarget();
    mc.registerTool = function registerTool(tool, opts) {
      if (!tool || !tool.name) return;
      if (opts && opts.signal && opts.signal.aborted) return;
      const entry = {
        name: tool.name,
        description: tool.description || '',
        inputSchema: typeof tool.inputSchema === 'string'
          ? tool.inputSchema
          : JSON.stringify(tool.inputSchema || { type: 'object', properties: {} }),
        execute: tool.execute || tool.callback || tool.handler || null,
        origin: window.location ? window.location.origin : '',
      };
      store.set(tool.name, entry);
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', () => {
          if (store.get(tool.name) === entry) store.delete(tool.name);
        }, { once: true });
      }
      mc.dispatchEvent(new Event('toolchange'));
    };
    mc.unregisterTool = function unregisterTool(name) {
      if (store.delete(name)) mc.dispatchEvent(new Event('toolchange'));
    };
    mc.provideContext = function provideContext(cfg) {
      store.clear();
      const list = (cfg && Array.isArray(cfg.tools)) ? cfg.tools : [];
      for (const t of list) mc.registerTool(t);
    };
    mc.getTools = async function getTools() {
      return [...store.values()].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        origin: t.origin,
      }));
    };
    mc.executeTool = async function executeTool(toolObj, rawArgs) {
      const name = typeof toolObj === 'string' ? toolObj : (toolObj && toolObj.name);
      const entry = store.get(name);
      if (!entry || typeof entry.execute !== 'function') {
        throw new Error(`WebMCP tool "${name}" is not registered.`);
      }
      const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : (rawArgs || {});
      return entry.execute(args);
    };
    try {
      Object.defineProperty(target, 'modelContext', {
        value: mc,
        configurable: true,
        enumerable: true,
      });
    } catch (_) {
      target.modelContext = mc;
    }
  }

  // Provide non-invasive polyfill on Chromium builds without native WebMCP
  installContextOn(document);
  if (!navigator.modelContext && document.modelContext) {
    try {
      Object.defineProperty(navigator, 'modelContext', {
        get: () => document.modelContext,
        configurable: true,
      });
    } catch (_) { /* noop */ }
  }
  window.__webmcpHarnessStore__ = store;
};

function createWebMcpHarness(page, { installPolyfill = true } = {}) {
  let initPromise = null;
  if (installPolyfill && page && typeof page.addInitScript === 'function') {
    initPromise = page.addInitScript(INIT_SCRIPT);
  }

  async function ensureReady() {
    if (initPromise) {
      await initPromise;
      initPromise = null;
    }
  }

  async function listTools() {
    await ensureReady();
    return page.evaluate(async () => {
      const seen = new Map();
      const contexts = [document.modelContext, navigator.modelContext, window.modelContext].filter(Boolean);
      for (const ctx of contexts) {
        if (typeof ctx.getTools === 'function') {
          try {
            const list = await ctx.getTools();
            for (const t of (list || [])) {
              if (!t || !t.name) continue;
              let schema = t.inputSchema;
              if (typeof schema === 'string') {
                try { schema = JSON.parse(schema); } catch (_) { /* keep raw */ }
              }
              seen.set(t.name, {
                name: t.name,
                description: t.description || '',
                registration: 'javascript',
                inputSchema: schema || null,
              });
            }
          } catch (_) { /* ignore */ }
        }
      }
      for (const form of document.querySelectorAll('form[toolname]')) {
        const name = form.getAttribute('toolname');
        if (!name) continue;
        seen.set(name, {
          name,
          description: form.getAttribute('tooldescription') || '',
          registration: 'declarative',
          inputSchema: null,
        });
      }
      return [...seen.values()];
    });
  }

  async function waitForTool(toolName, { timeout = 10000, pollInterval = 150 } = {}) {
    await ensureReady();
    const started = Date.now();
    while (true) {
      const tools = await listTools().catch(() => []);
      const found = tools.find((t) => t.name === toolName);
      if (found) return found;
      if (Date.now() - started >= timeout) {
        const available = tools.map((t) => t.name).join(', ') || '(none)';
        throw new Error(
          `Timed out after ${timeout}ms waiting for WebMCP tool "${toolName}" on ${page.url()}. `
          + `Available tools: ${available}.`
        );
      }
      await new Promise((r) => setTimeout(r, pollInterval));
    }
  }

  async function callTool(toolName, args = {}, { submitForms = false } = {}) {
    await ensureReady();
    return page.evaluate(async ({ name, params, submit }) => {
      function parseMaybeJson(val) {
        if (val === undefined || val === null) return null;
        if (typeof val === 'object') {
          if (!Array.isArray(val) && Array.isArray(val.content)) {
            const texts = val.content
              .filter((b) => b && typeof b === 'object' && typeof b.text === 'string')
              .map((b) => b.text);
            if (texts.length) return parseMaybeJson(texts.join('\n'));
          }
          return val;
        }
        const s = String(val).trim();
        if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
          try { return JSON.parse(s); } catch (_) { /* keep string */ }
        }
        return s;
      }

      function setFieldValue(el, value) {
        const prop = el.type === 'checkbox' || el.type === 'radio' ? 'checked' : 'value';
        let proto = Object.getPrototypeOf(el);
        while (proto && !Object.getOwnPropertyDescriptor(proto, prop)) proto = Object.getPrototypeOf(proto);
        const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
        if (desc && desc.set) desc.set.call(el, value);
        else el[prop] = value;
      }

      function findForm(toolNameTarget) {
        for (const form of document.querySelectorAll('form[toolname]')) {
          if (form.getAttribute('toolname') === toolNameTarget) return form;
        }
        return null;
      }

      const urlBefore = window.location.href;
      const started = Date.now();
      const form = findForm(name);

      if (form) {
        const populated = {};
        for (const el of form.querySelectorAll('input, select, textarea')) {
          const fieldName = el.getAttribute('name') || el.id;
          if (!fieldName || !(fieldName in params)) continue;
          const val = params[fieldName];
          if (el.type === 'checkbox') setFieldValue(el, Boolean(val));
          else if (el.type === 'radio') { if (el.value === String(val)) setFieldValue(el, true); }
          else setFieldValue(el, val === undefined || val === null ? '' : String(val));
          populated[fieldName] = el.type === 'checkbox' ? el.checked : el.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const byAttr = form.hasAttribute('toolautosubmit') && form.getAttribute('toolautosubmit') !== 'false';
        const shouldSubmit = byAttr || Boolean(submit);
        if (!shouldSubmit) {
          const data = {
            success: true,
            submitted: false,
            message: 'Fields filled in but NOT submitted.',
            populatedFields: populated,
          };
          return {
            isError: false,
            data,
            raw: JSON.stringify(data),
            meta: { toolType: 'declarative', submitForm: false, urlBefore, urlAfter: window.location.href, durationMs: Date.now() - started },
          };
        }
        await new Promise((r) => setTimeout(r, 0));
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
        await new Promise((r) => setTimeout(r, 400));
        const data = {
          success: true,
          submitted: true,
          stillConnected: form.isConnected,
          populatedFields: populated,
        };
        return {
          isError: false,
          data,
          raw: JSON.stringify(data),
          meta: { toolType: 'declarative', submitForm: true, urlBefore, urlAfter: window.location.href, durationMs: Date.now() - started },
        };
      }

      // Narrow platform-only retry regex matching lib/webmcp-schema.js: fires ONLY
      // when the runtime rejects an object argument before executing the tool.
      // Never retry generic business errors mentioning "JSON" (prevents double writes).
      const JSON_ARGUMENT_ERROR = /failed to parse [^.]* input|failed to parse input/i;
      const styleMap = window.__webmcpHarnessArgStyles__ || (window.__webmcpHarnessArgStyles__ = new WeakMap());

      async function invokeContextTool(ctx, match, inputParams) {
        const learned = styleMap.get(ctx);
        const order = learned === 'string' ? ['string', 'object'] : ['object', 'string'];
        let lastErr = null;
        for (let i = 0; i < order.length; i++) {
          const style = order[i];
          const arg = style === 'string' ? JSON.stringify(inputParams) : inputParams;
          try {
            const res = await ctx.executeTool(match, arg);
            styleMap.set(ctx, style);
            return res;
          } catch (err) {
            lastErr = err;
            const msg = String((err && err.message) || err);
            if (i === 0 && JSON_ARGUMENT_ERROR.test(msg)) continue;
            throw err;
          }
        }
        throw lastErr;
      }

      const contexts = [document.modelContext, navigator.modelContext, window.modelContext].filter(Boolean);
      const availableSchemas = {};
      for (const ctx of contexts) {
        if (typeof ctx.getTools === 'function' && typeof ctx.executeTool === 'function') {
          const tools = await ctx.getTools();
          for (const t of (tools || [])) {
            if (t && t.name) availableSchemas[t.name] = t.inputSchema || null;
          }
          const match = (tools || []).find((t) => t && t.name === name);
          if (match) {
            try {
              const res = await invokeContextTool(ctx, match, params);
              // Preserve explicit MCP boolean isError before unwrapping content blocks.
              const explicitIsError = (res && typeof res === 'object' && !Array.isArray(res) && typeof res.isError === 'boolean')
                ? res.isError
                : null;
              const data = parseMaybeJson(res);
              const raw = typeof res === 'string' ? res : JSON.stringify(res);
              const unwrappedText = typeof data === 'string' ? data : JSON.stringify(data);
              const isError = explicitIsError !== null
                ? explicitIsError
                : /^Error:|\b(FAILED|ERROR)\b/.test(String(unwrappedText || ''));
              return {
                isError,
                data,
                raw,
                meta: { toolType: 'javascript', submitForm: false, urlBefore, urlAfter: window.location.href, durationMs: Date.now() - started },
              };
            } catch (err) {
              return {
                isError: true,
                data: { error: String((err && err.message) || err), inputSchema: match.inputSchema || null },
                raw: 'Error: ' + String((err && err.message) || err),
                meta: { toolType: 'javascript', urlBefore, urlAfter: window.location.href, durationMs: Date.now() - started },
              };
            }
          }
        }
      }

      return {
        isError: true,
        data: { error: `Tool "${name}" not found`, availableTools: Object.keys(availableSchemas), availableSchemas },
        raw: `Error: WebMCP tool "${name}" is not registered. Available: ${Object.keys(availableSchemas).join(', ') || '(none)'}`,
        meta: { toolType: 'unknown', urlBefore, urlAfter: window.location.href, durationMs: Date.now() - started },
      };
    }, { name: toolName, params: args || {}, submit: Boolean(submitForms) });
  }

  return {
    listTools,
    waitForTool,
    callTool,
  };
}

module.exports = {
  INIT_SCRIPT,
  createWebMcpHarness,
};
