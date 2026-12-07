/**
 * WebMCP Local Agent - page-hook.js
 *
 * Runs in the page's MAIN world (document_start) so it can see the real
 * `navigator.modelContext` / `window.modelContext` object, which is invisible
 * from a content script's isolated world.
 *
 * The technique of wrapping `provideContext()` / `registerTool()` to discover
 * the tools a page declares follows the approach of François Beaufort's
 * "Model Context Tool Inspector":
 *   https://github.com/beaufortfrancois/model-context-tool-inspector
 * See the README for full credits.
 */
(() => {
  'use strict';

  const TO_PAGE = 'webmcp-local-agent:to-page';
  const FROM_PAGE = 'webmcp-local-agent:from-page';
  const FLAG = '__webmcpLocalAgentHook__';

  if (window[FLAG]) return;
  window[FLAG] = true;

  /** @type {Map<string, {descriptor: object, execute: Function|null, source: string}>} */
  const registry = new Map();

  // Whether we were in place before the page could register anything. If we
  // arrived late (rescue injection into an already-loaded tab) then "the
  // wrapper never saw it" proves nothing, and registration stays unknown.
  const installedEarly = document.readyState === 'loading';
  /** Tool names seen going through the wrapped script API. */
  const registeredByScript = new Set();
  const patchedObjects = new WeakSet();

  const isFn = (value) => typeof value === 'function';
  const S = window.__WebMCPLocalAgentSchema;

  function rawSchemaOf(tool) {
    if (!tool || typeof tool !== 'object') return null;
    if (tool.inputSchema !== undefined) return tool.inputSchema;
    if (tool.input_schema !== undefined) return tool.input_schema;
    if (tool.parameters !== undefined) return tool.parameters;
    if (tool.params !== undefined) return tool.params;
    if (tool.schema !== undefined) return tool.schema;
    if (tool.properties !== undefined && typeof tool.properties === 'object') {
      return { type: 'object', properties: tool.properties, required: tool.required || [] };
    }
    return null;
  }

  function executorOf(tool) {
    for (const key of ['execute', 'callback', 'handler', 'run', 'invoke']) {
      if (isFn(tool[key])) return tool[key].bind(tool);
    }
    return null;
  }

  /**
   * A declaratively registered tool is a <form toolname="..."> in the document.
   * RegisteredTool exposes nothing about its own registration, so the markup is
   * the only evidence available.
   */
  function findDeclarativeForm(name) {
    try {
      for (const form of document.querySelectorAll('form[toolname]')) {
        if (form.getAttribute('toolname') === name) return form;
      }
    } catch (_) { /* noop */ }
    return null;
  }

  function parseFormToTool(form) {
    if (!form || !(form instanceof Element)) return null;
    const name = form.getAttribute('toolname');
    if (!name) return null;

    const description = form.getAttribute('tooldescription') ||
      form.getAttribute('description') ||
      form.getAttribute('title') ||
      '';

    const properties = {};
    const required = [];

    const elements = form.querySelectorAll('input, select, textarea');
    for (const el of elements) {
      const fieldName = el.getAttribute('name') || el.id;
      if (!fieldName) continue;

      const fieldType = (el.getAttribute('type') || el.tagName.toLowerCase()).toLowerCase();
      if (['submit', 'button', 'reset', 'image'].includes(fieldType)) continue;

      const fieldDesc = el.getAttribute('tooldescription') ||
        el.getAttribute('toolparamdescription') ||
        el.getAttribute('placeholder') ||
        el.title ||
        '';

      const isRequired = el.hasAttribute('required') || el.required;
      if (isRequired) required.push(fieldName);

      const prop = {
        type: fieldType === 'number' || fieldType === 'range' ? 'number' :
              fieldType === 'checkbox' ? 'boolean' : 'string',
        description: fieldDesc,
      };

      if (el.tagName.toLowerCase() === 'select') {
        const options = [...el.querySelectorAll('option')].map((opt) => opt.value || opt.textContent.trim()).filter(Boolean);
        if (options.length) prop.enum = options;
      }

      properties[fieldName] = prop;
    }

    return {
      name,
      description,
      inputSchema: {
        type: 'object',
        properties,
        ...(required.length ? { required } : {}),
      },
    };
  }

  function scanDeclarativeForms() {
    const found = [];
    try {
      const forms = document.querySelectorAll('form[toolname]');
      for (const form of forms) {
        const parsed = parseFormToTool(form);
        if (parsed) found.push(parsed);
      }
    } catch (_) { /* noop */ }
    return found;
  }

  /**
   * Sets a field the way typing would. Assigning `el.value` directly is invisible to React
   * (and similar frameworks): their value tracker sees no change on the following `input`
   * event, so the page keeps its old state. Measured on Google's hotel-chain demo: the box
   * showed "Carlos", the booking would have gone out as the prefilled "Jane".
   */
  function setFieldValue(el, value) {
    const prop = el.type === 'checkbox' || el.type === 'radio' ? 'checked' : 'value';
    let proto = Object.getPrototypeOf(el);
    while (proto && !Object.getOwnPropertyDescriptor(proto, prop)) proto = Object.getPrototypeOf(proto);
    const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (desc && desc.set) desc.set.call(el, value);
    else el[prop] = value;
  }

  const SUBMIT_SETTLE_MS = 400;

  /**
   * Fills a <form toolname> and, when the form asks for it (`toolautosubmit`) or the user
   * enabled "Submit declarative forms" for testing, submits it. A form that is filled but
   * not submitted is reported as exactly that, never as a plain success: the model read
   * `success: true` and announced a booking that had not been made.
   */
  async function executeDeclarativeForm(form, params, options) {
    if (!form) return { success: false, error: 'Form not found in document.' };
    const inputs = form.querySelectorAll('input, select, textarea');
    const populated = {};
    for (const el of inputs) {
      const fieldName = el.getAttribute('name') || el.id;
      if (!fieldName || !(fieldName in params)) continue;
      const val = params[fieldName];

      if (el.type === 'checkbox') {
        setFieldValue(el, Boolean(val));
      } else if (el.type === 'radio') {
        if (el.value === String(val)) setFieldValue(el, true);
      } else {
        setFieldValue(el, val === undefined || val === null ? '' : String(val));
      }

      populated[fieldName] = el.type === 'checkbox' ? el.checked : el.value;

      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (_) { /* noop */ }
    }

    const byAttribute = form.hasAttribute('toolautosubmit') && form.getAttribute('toolautosubmit') !== 'false';
    const shouldSubmit = byAttribute || Boolean(options && options.submitForms);

    if (!shouldSubmit) {
      return {
        success: true,
        submitted: false,
        message: 'Fields filled in but NOT submitted: this form waits for the user to review and submit it. '
          + 'Nothing has been sent yet. Ask the user to press the form\'s submit button; do not report the action as done.',
        populatedFields: populated,
      };
    }

    // Let the framework commit the field updates before the submit handler reads them.
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      if (typeof form.requestSubmit === 'function') {
        form.requestSubmit(); // runs constraint validation and the default submitter, like a click
      } else {
        const submitBtn = form.querySelector('button[type="submit"], input[type="submit"]');
        if (submitBtn) submitBtn.click();
        else form.submit();
      }
    } catch (err) {
      return { success: false, error: String((err && err.message) || err) };
    }

    // A form that is still on screen afterwards was most likely rejected by the page.
    await new Promise((resolve) => setTimeout(resolve, SUBMIT_SETTLE_MS));
    if (form.isConnected) {
      const invalid = [...form.querySelectorAll(':invalid, [aria-invalid="true"]')]
        .map((el) => el.getAttribute('name') || el.id)
        .filter(Boolean);
      return {
        success: true,
        submitted: true,
        message: 'Form submitted, but it is still on the page'
          + (invalid.length ? '; these fields are marked invalid: ' + invalid.join(', ') : '')
          + '. The page may have rejected it; check before reporting success.',
        populatedFields: populated,
      };
    }
    return {
      success: true,
      submitted: true,
      message: 'Form submitted; the page replaced it (usually a confirmation).',
      populatedFields: populated,
    };
  }

  function registrationOf(name) {
    if (registeredByScript.has(name)) return 'javascript';
    if (findDeclarativeForm(name)) return 'declarative';
    // Never claim "JavaScript API" just because nothing else matched: that is
    // exactly the guess that mislabelled declarative forms before.
    return 'unknown';
  }

  function remember(tool, source, options) {
    const keepExisting = Boolean(options && options.keepExisting);
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string') return;
    if (options && options.viaScript) registeredByScript.add(tool.name);
    if (keepExisting && registry.has(tool.name)) {
      // A wrapper may have already recorded this tool before getTools() sees
      // it. Preserve the wrapper's executor, but remember that the platform
      // has now confirmed it belongs to this context's live listing.
      if (options && options.fromLiveListing) {
        registry.get(tool.name).seenInLiveListing = true;
      }
      return;
    }

    // The native API serialises inputSchema to a JSON string; imperative
    // registrations pass an object. Normalise here so nothing downstream has to
    // care, and keep the parse failure instead of pretending the tool takes no
    // input.
    const normalized = S.safeNormalizeInputSchema(rawSchemaOf(tool));

    registry.set(tool.name, {
      descriptor: {
        name: tool.name,
        description: tool.description || tool.title || '',
        inputSchema: normalized.schema,
        schemaError: normalized.error,
        annotations: tool.annotations || null,
        origin: typeof tool.origin === 'string' ? tool.origin : null,
        registration: registrationOf(tool.name),
        installedEarly,
        source,
      },
      execute: executorOf(tool),
      viaScript: Boolean(options && options.viaScript),
      // Keep legacy wrapper-only registrations, but reconcile tools that a
      // live getTools() listing has confirmed on each later listing.
      seenInLiveListing: Boolean(options && options.fromLiveListing),
      source,
    });
  }

  /**
   * getTools() is the authoritative native view of a context. The registry is
   * still needed for legacy wrapper-only APIs, but retaining a tool that was
   * previously returned by getTools() after it disappears is stale state on an
   * SPA route change. Do not evict wrapper-only entries which have never been
   * confirmed by getTools(): old/polyfilled contexts can expose those through
   * registerTool()/provideContext() without listing them.
   */
  function reconcileLiveListing(source, tools) {
    const liveNames = new Set((tools || [])
      .filter((tool) => tool && typeof tool.name === 'string')
      .map((tool) => tool.name));

    for (const [name, item] of registry) {
      if (item.source === source && item.seenInLiveListing && !liveNames.has(name)) {
        registry.delete(name);
      }
    }
  }

  let notifyTimer = null;
  function notifyToolsChanged() {
    clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => {
      window.postMessage({ channel: FROM_PAGE, event: 'tools-changed' }, '*');
    }, 120);
  }

  // --- Wrapping the page API ----------------------------------------------

  function patch(target, label) {
    if (!target || typeof target !== 'object' || patchedObjects.has(target)) return;
    patchedObjects.add(target);

    if (isFn(target.provideContext)) {
      const original = target.provideContext.bind(target);
      try {
        target.provideContext = function (config, ...rest) {
          try {
            // provideContext() replaces the whole *script-registered* set.
            // Wiping the map wholesale also removed declarative tools, which
            // only ever come from getTools(), until the next listing.
            for (const [name, item] of registry) {
              if (item.viaScript) registry.delete(name);
            }
            const tools = config && config.tools;
            if (Array.isArray(tools)) tools.forEach((tool) => remember(tool, label, { viaScript: true }));
            notifyToolsChanged();
          } catch (_) { /* never break the page */ }
          return original(config, ...rest);
        };
      } catch (_) { /* non-writable property */ }
    }

    if (isFn(target.registerTool)) {
      const original = target.registerTool.bind(target);
      try {
        target.registerTool = function (...args) {
          try {
            // Shape A: registerTool({ name, description, inputSchema, execute })
            // Shape B: registerTool(name, config, handler)  (MCP SDK style)
            let name;
            let signal;
            if (typeof args[0] === 'string') {
              name = args[0];
              const config = args[1] || {};
              const handler = args[2];
              remember(Object.assign({}, config, { name, execute: handler }), label, { viaScript: true });
              signal = args[3] && args[3].signal;
            } else {
              name = args[0] && args[0].name;
              remember(args[0], label, { viaScript: true });
              signal = args[1] && args[1].signal;
            }
            forgetOnAbort(name, signal);
            notifyToolsChanged();
          } catch (_) { /* noop */ }
          return original(...args);
        };
      } catch (_) { /* noop */ }
    }

    if (isFn(target.unregisterTool)) {
      const original = target.unregisterTool.bind(target);
      try {
        target.unregisterTool = function (name, ...rest) {
          try {
            registry.delete(typeof name === 'string' ? name : name && name.name);
            notifyToolsChanged();
          } catch (_) { /* noop */ }
          return original(name, ...rest);
        };
      } catch (_) { /* noop */ }
    }
  }

  /**
   * The current API unregisters with `registerTool(tool, { signal })` + `abort()`, not
   * unregisterTool() (Google's use-webmcp-tool does it on every unmount). getTools()
   * reconciliation catches that on native contexts; a polyfill without getTools() would keep
   * the aborted tool forever. Only the entry this call created is removed: React aborts the
   * old registration around registering the new one under the same name.
   */
  function forgetOnAbort(name, signal) {
    if (typeof name !== 'string' || !signal || typeof signal.addEventListener !== 'function') return;
    const entry = registry.get(name);
    const forget = () => {
      if (registry.get(name) !== entry) return;
      registry.delete(name);
      notifyToolsChanged();
    };
    if (signal.aborted) forget();
    else signal.addEventListener('abort', forget, { once: true });
  }

  function contextObjects() {
    const found = [];
    const push = (obj, label) => {
      if (obj && typeof obj === 'object' && !found.some((entry) => entry.obj === obj)) {
        found.push({ obj, label });
      }
    };
    // document.modelContext is where the current native API lives; the others
    // are earlier drafts and polyfills still found in the wild.
    try { push(document.modelContext, 'document.modelContext'); } catch (_) { /* noop */ }
    try { push(navigator.modelContext, 'navigator.modelContext'); } catch (_) { /* noop */ }
    try { push(window.modelContext, 'window.modelContext'); } catch (_) { /* noop */ }
    try { push(navigator.modelContextTesting, 'navigator.modelContextTesting'); } catch (_) { /* noop */ }
    try { push(document.modelContextTesting, 'document.modelContextTesting'); } catch (_) { /* noop */ }
    try { push(window.modelContextTesting, 'window.modelContextTesting'); } catch (_) { /* noop */ }
    try { push(window.agent && window.agent.modelContext, 'window.agent.modelContext'); } catch (_) { /* noop */ }
    try { push(window.agent, 'window.agent'); } catch (_) { /* noop */ }
    return found;
  }

  function patchAll() {
    for (const entry of contextObjects()) patch(entry.obj, entry.label);
    listenEverywhere();
    patchHistory();
  }

  function patchHistory() {
    if (window.history && !patchedObjects.has(window.history)) {
      patchedObjects.add(window.history);
      for (const method of ['pushState', 'replaceState']) {
        if (isFn(window.history[method])) {
          const original = window.history[method].bind(window.history);
          try {
            window.history[method] = function (...args) {
              const res = original(...args);
              notifyToolsChanged();
              return res;
            };
          } catch (_) { /* noop */ }
        }
      }
    }
    try { window.addEventListener('popstate', notifyToolsChanged); } catch (_) { /* noop */ }
    try { window.addEventListener('hashchange', notifyToolsChanged); } catch (_) { /* noop */ }
  }

  // The platform announces every registration and unregistration with a
  // `toolchange` event. The spec fires it at the document's relevant global
  // object and puts an `ontoolchange` handler on ModelContext, so listen in
  // both places plus the context objects themselves — whichever exists wins.
  //
  // This is the signal that covers declaratively registered tools: nothing
  // calls provideContext()/registerTool() for a <form toolname>, so the
  // wrappers above never see them, and the browser is the only thing that
  // knows when the markup produced or destroyed a tool.
  const toolChangeTargets = new WeakSet();

  function onToolChange() {
    notifyToolsChanged();
  }

  function listenForToolChange(target) {
    if (!target || toolChangeTargets.has(target)) return;
    if (typeof target.addEventListener !== 'function') return;
    toolChangeTargets.add(target);
    try {
      target.addEventListener('toolchange', onToolChange);
    } catch (_) { /* noop */ }
  }

  function listenEverywhere() {
    try { listenForToolChange(window); } catch (_) { /* noop */ }
    try { listenForToolChange(document); } catch (_) { /* noop */ }
    for (const entry of contextObjects()) listenForToolChange(entry.obj);
  }

  // A polyfilled page has no such event, and neither does a browser without
  // WebMCP, so the DOM watch below stays as the fallback for those.
  let lastFormSignature = '';
  let formCheckTimer = null;

  function formSignature() {
    try {
      return [...document.querySelectorAll('form[toolname]')]
        .map((form) => form.getAttribute('toolname'))
        .sort()
        .join('|');
    } catch (_) {
      return '';
    }
  }

  function scheduleFormCheck() {
    // Throttled: a busy SPA mutates constantly and the query is not free.
    if (formCheckTimer) return;
    formCheckTimer = setTimeout(() => {
      formCheckTimer = null;
      const signature = formSignature();
      if (signature !== lastFormSignature) {
        lastFormSignature = signature;
        notifyToolsChanged();
      }
    }, 400);
  }

  try {
    new MutationObserver(scheduleFormCheck)
      .observe(document.documentElement, { childList: true, subtree: true });
  } catch (_) { /* noop */ }

  // The API may show up later (polyfills, deferred bundles), so keep retrying.
  patchAll();
  document.addEventListener('DOMContentLoaded', patchAll, { once: true });
  window.addEventListener('load', patchAll, { once: true });
  let retries = 0;
  const retryTimer = setInterval(() => {
    patchAll();
    if (++retries > 30) clearInterval(retryTimer); // ~15 s
  }, 500);

  // --- Discovery and execution --------------------------------------------

  async function snapshot(options) {
    patchAll();

    // Clean up stale declarative form tools whose <form toolname="..."> is no longer in the DOM
    for (const [name, item] of registry) {
      if (item.source === 'form[toolname]' || item.descriptor.registration === 'declarative') {
        if (!findDeclarativeForm(name)) {
          registry.delete(name);
        }
      }
    }

    const fromOrigins = options && Array.isArray(options.fromOrigins) && options.fromOrigins.length
      ? options.fromOrigins
      : null;
    const errors = [];
    let discovered = 0;

    for (const entry of contextObjects()) {
      // Script registrations already sit in the registry, put there by the
      // wrappers. Declaratively registered tools exist nowhere but here, so a
      // failure in this loop makes them silently disappear while JavaScript
      // ones carry on working — which is exactly how it looked from outside.
      for (const key of ['tools', 'getTools', 'listTools']) {
        try {
          let value = entry.obj[key];
          if (value === undefined) continue;
          if (isFn(value)) {
            // getTools() answers only for its own document unless the origins
            // of the other frames are named. Older shapes take no argument, so
            // fall back rather than lose the whole listing.
            value = fromOrigins && key === 'getTools'
              ? await value.call(entry.obj, { fromOrigins }).catch(() => value.call(entry.obj))
              : await value.call(entry.obj);
          } else {
            value = await value;
          }
          const list = Array.isArray(value)
            ? value
            : (value && Array.isArray(value.tools) ? value.tools : null);
          if (list) {
            // Unlike `tools` and `listTools`, native getTools() is the live
            // WebMCP source of truth. Reconcile before adding the current
            // entries so navigating away from a tool-bearing SPA route cannot
            // leave its old tools cached indefinitely.
            if (key === 'getTools') reconcileLiveListing(entry.label, list);
            discovered += list.length;
            list.forEach((tool) => remember(tool, entry.label, {
              keepExisting: true,
              fromLiveListing: key === 'getTools',
            }));
          }
        } catch (err) {
          errors.push(entry.label + '.' + key + ': ' + String((err && err.message) || err));
        }
      }
    }

    for (const tool of scanDeclarativeForms()) {
      discovered++;
      remember(tool, 'form[toolname]', { keepExisting: true });
    }

    return {
      tools: [...registry.values()].map((item) => item.descriptor),
      // Reported, not swallowed: without this the panel cannot tell "this page
      // has no declarative tools" from "asking for them threw".
      errors,
      discovered,
      formsInDom: formSignature().split('|').filter(Boolean).length,
    };
  }

  async function executeTool(name, args, origin, options) {
    const params = args && typeof args === 'object' ? args : {};
    const contexts = contextObjects().map((entry) => entry.obj);

    // Declarative HTML form tool check: if <form toolname="..."> exists in DOM, execute it directly
    const declForm = findDeclarativeForm(name);
    if (declForm) {
      return executeDeclarativeForm(declForm, params, options);
    }

    // Primary path for JS registered tools:
    const resolved = await S.resolveRegisteredTool(contexts, name, origin, window);
    if (resolved) {
      try {
        return await S.callExecuteTool(resolved.context, resolved.tool, params);
      } catch (_) {
        // Native execution failed, try fallback callback or form submission
      }
    }

    // Imperative registration: the page handed us the callback itself.
    const entry = registry.get(name);
    if (entry && entry.execute) {
      try {
        return await entry.execute(params);
      } catch (err1) {
        try {
          const payload = Object.assign({}, params);
          if (!('arguments' in payload)) payload.arguments = params;
          if (!('name' in payload)) payload.name = name;
          return await entry.execute(payload);
        } catch (err2) {
          try {
            return await entry.execute(JSON.stringify(params));
          } catch (_) {
            throw err1;
          }
        }
      }
    }

    // Declarative form fallback in DOM
    const form = findDeclarativeForm(name);
    if (form) {
      return executeDeclarativeForm(form, params, options);
    }

    // Older shapes, and only for contexts that do not implement the current
    // one: calling these first and swallowing the resulting TypeError would
    // hide real failures.
    for (const context of contexts) {
      if (S.supportsRegisteredToolApi(context)) continue;
      if (isFn(context.callTool)) {
        try { return await context.callTool(name, params); } catch (_) { return await context.callTool(name, JSON.stringify(params)); }
      }
      if (isFn(context.executeTool)) {
        try { return await context.executeTool(name, params); } catch (_) { return await context.executeTool(name, JSON.stringify(params)); }
      }
    }

    if (contexts.some(S.supportsRegisteredToolApi)) {
      throw new Error('WebMCP tool "' + name + '" is no longer registered on this page.');
    }
    throw new Error('The page exposes no tool named "' + name + '".');
  }

  /** Makes the value safe for structuredClone (postMessage). */
  function serializable(value) {
    if (value === undefined || value === null) return null;
    const type = typeof value;
    if (type === 'string' || type === 'number' || type === 'boolean') return value;
    if (typeof Node !== 'undefined' && value instanceof Node) {
      return value.outerHTML || value.textContent || String(value);
    }
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_) {
      return String(value);
    }
  }

  // --- Console capture ---------------------------------------------------
  //
  // While the panel records a session it asks for the page's errors, so a failure
  // that happened mid-video leaves a log next to it. Off by default: nothing is
  // wrapped and nothing is posted until `console-capture` enables it.

  const CAPTURE_MAX_CHARS = 600;
  let capturing = false;
  const originalConsole = {};

  function describe(value) {
    try {
      if (value instanceof Error) return value.stack || (value.name + ': ' + value.message);
      if (typeof value === 'string') return value;
      if (value === undefined) return 'undefined';
      return JSON.stringify(value) || String(value);
    } catch (_) {
      return String(value);
    }
  }

  function emitConsole(level, text) {
    if (!capturing) return;
    window.postMessage({
      channel: FROM_PAGE,
      event: 'console',
      entry: { t: Date.now(), level, text: String(text).slice(0, CAPTURE_MAX_CHARS) },
    }, '*');
  }

  function onWindowError(event) {
    const target = event && event.target;
    // A failed <img>/<script>/<link> fires 'error' at the element, not at window.
    if (target && target !== window && target.tagName) {
      emitConsole('error', 'Failed to load <' + String(target.tagName).toLowerCase() + '> '
        + String(target.src || target.href || ''));
      return;
    }
    const where = event && event.filename ? ' (' + event.filename + ':' + event.lineno + ')' : '';
    emitConsole('error', 'Uncaught ' + describe((event && event.error) || (event && event.message)) + where);
  }

  function onRejection(event) {
    emitConsole('error', 'Unhandled promise rejection: ' + describe(event && event.reason));
  }

  function setConsoleCapture(on) {
    on = Boolean(on);
    if (on === capturing) return;
    capturing = on;
    const method = on ? 'addEventListener' : 'removeEventListener';
    window[method]('error', onWindowError, true);
    window[method]('unhandledrejection', onRejection);
    if (typeof console === 'undefined') return;
    for (const level of ['error', 'warn']) {
      if (on) {
        const original = console[level];
        if (typeof original !== 'function') continue;
        originalConsole[level] = original;
        console[level] = function (...args) {
          // Never let capturing break the page's own logging.
          try { emitConsole(level, args.map(describe).join(' ')); } catch (_) { /* noop */ }
          return original.apply(this, args);
        };
      } else if (originalConsole[level]) {
        console[level] = originalConsole[level];
        delete originalConsole[level];
      }
    }
  }

  function safeHref() {
    try {
      return (window && window.location && typeof window.location.href === 'string') ? window.location.href : '';
    } catch (_) {
      return '';
    }
  }

  function collectTexts(selector, limit, maxChars) {
    const out = [];
    try {
      if (!document || typeof document.querySelectorAll !== 'function') return out;
      const seen = new Set();
      for (const el of document.querySelectorAll(selector)) {
        const raw = (el && (el.innerText || el.textContent)) ? String(el.innerText || el.textContent) : '';
        const text = raw.replace(/\s+/g, ' ').trim();
        if (!text || seen.has(text)) continue;
        seen.add(text);
        out.push(text.slice(0, maxChars));
        if (out.length >= limit) break;
      }
    } catch (_) { /* noop */ }
    return out;
  }

  function getDomSummary() {
    let textSnippet = '';
    try {
      const raw = document && document.body ? (document.body.innerText || document.body.textContent || '') : '';
      textSnippet = String(raw).replace(/\s+/g, ' ').trim().slice(0, 800);
    } catch (_) { /* noop */ }
    return {
      url: safeHref(),
      title: (document && typeof document.title === 'string') ? document.title : '',
      viewport: {
        width: Number(window && window.innerWidth) || 0,
        height: Number(window && window.innerHeight) || 0,
      },
      headings: collectTexts('h1, h2', 4, 160),
      alerts: collectTexts('[role="alert"], [aria-live], .confirmation, .status, .toast', 4, 200),
      textSnippet,
    };
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== TO_PAGE || typeof data.id !== 'string') return;

    const reply = (result, error, meta) => {
      const msg = { channel: FROM_PAGE, id: data.id, result, error: error || null };
      if (meta !== undefined && meta !== null) msg.meta = meta;
      window.postMessage(msg, '*');
    };

    try {
      if (data.action === 'list') {
        reply(serializable(await snapshot(data.payload)));
      } else if (data.action === 'execute') {
        const payload = data.payload || {};
        const urlBefore = safeHref();
        const started = Date.now();
        const isDecl = Boolean(findDeclarativeForm(payload.name));
        const toolType = isDecl ? 'declarative' : (registrationOf(payload.name) === 'declarative' ? 'declarative' : 'javascript');
        const regEntry = registry.get(payload.name);
        const inputSchema = regEntry && regEntry.descriptor ? regEntry.descriptor.inputSchema : null;
        try {
          const res = await executeTool(payload.name, payload.args, payload.origin, { submitForms: Boolean(payload.submitForms) });
          const urlAfter = safeHref();
          const submitForm = Boolean(
            toolType === 'declarative'
            && ((res && res.submitted === true) || (Boolean(payload.submitForms) && !(res && res.submitted === false)))
          );
          const meta = serializable({
            toolType,
            submitForm,
            urlBefore,
            urlAfter,
            frameUrl: urlBefore,
            durationMs: Math.max(0, Date.now() - started),
            inputSchema,
          });
          reply(serializable(res), null, meta);
        } catch (execErr) {
          const meta = serializable({
            toolType,
            submitForm: Boolean(toolType === 'declarative' && payload.submitForms),
            urlBefore,
            urlAfter: safeHref(),
            frameUrl: urlBefore,
            durationMs: Math.max(0, Date.now() - started),
            inputSchema,
          });
          reply(null, String((execErr && execErr.message) || execErr), meta);
        }
      } else if (data.action === 'dom-summary') {
        reply(serializable(getDomSummary()));
      } else if (data.action === 'console-capture') {
        setConsoleCapture(data.payload && data.payload.enabled);
        reply({ ok: true });
      } else {
        reply(null, 'Unknown action: ' + String(data.action));
      }
    } catch (err) {
      reply(null, String((err && err.message) || err));
    }
  });
})();
