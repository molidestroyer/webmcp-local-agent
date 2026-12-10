/**
 * WebMCP Local Agent - lib/deterministic-runner.js (extension pages + node)
 *
 * Executes a RecordedWebMCPExecution (v1.0.0) directly against a page bridge
 * with ZERO LLM calls and ZERO tokens.
 *
 * Resilient to SPA transitions and full page reloads: polls `bridge.listTools()`
 * until each step's tool appears before resolving dynamic arguments and invoking
 * `bridge.executeTool(...)`.
 */
(function (root, factory) {
  const api = factory(root);
  root.__WebMCPDeterministicRunner = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const DEFAULT_TOOL_TIMEOUT_MS = 10000;
  const DEFAULT_POLL_MS = 250;

  function getResolver() {
    if (root && root.__WebMCPTemplateResolver) return root.__WebMCPTemplateResolver;
    if (typeof require === 'function') {
      try { return require('./template-resolver.js'); } catch (_) { /* noop */ }
    }
    return null;
  }

  function defaultSleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) return resolve();
      const timer = setTimeout(() => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function explicitMcpIsError(result) {
    if (result && typeof result === 'object' && !Array.isArray(result) && typeof result.isError === 'boolean') {
      return result.isError;
    }
    return null;
  }

  function unwrapMcpContent(result) {
    if (result && typeof result === 'object' && !Array.isArray(result) && Array.isArray(result.content)) {
      const texts = result.content
        .filter((b) => b && typeof b === 'object' && typeof b.text === 'string')
        .map((b) => b.text);
      if (texts.length) return texts.join('\n');
    }
    return result;
  }

  function parseResultData(result) {
    if (result === undefined || result === null) return null;
    const unwrapped = unwrapMcpContent(result);
    if (typeof unwrapped === 'object') return unwrapped;
    const text = String(unwrapped).trim();
    if ((text[0] === '{' && text[text.length - 1] === '}') || (text[0] === '[' && text[text.length - 1] === ']')) {
      try { return JSON.parse(text); } catch (_) { /* keep string */ }
    }
    return text;
  }

  function resultToText(result) {
    if (result === undefined || result === null) return '';
    const unwrapped = unwrapMcpContent(result);
    if (typeof unwrapped === 'string') return unwrapped;
    try { return JSON.stringify(unwrapped, null, 2); } catch (_) { return String(unwrapped); }
  }

  function looksLikeErrorOutput(text) {
    const s = String(text || '');
    return /^Error:/.test(s) || /\b(FAILED|ERROR)\b/.test(s);
  }

  function normalizeSchemaObj(schema) {
    if (!schema) return null;
    if (typeof schema === 'string') {
      try {
        const parsed = JSON.parse(schema);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch (_) {
        return null;
      }
    }
    return typeof schema === 'object' && !Array.isArray(schema) ? schema : null;
  }

  function extractEnumValues(propDef) {
    if (!propDef || typeof propDef !== 'object') return null;
    if (Array.isArray(propDef.enum)) return propDef.enum.slice();
    const list = Array.isArray(propDef.anyOf) ? propDef.anyOf : (Array.isArray(propDef.oneOf) ? propDef.oneOf : null);
    if (list) {
      const vals = list.filter((b) => b && Object.prototype.hasOwnProperty.call(b, 'const')).map((b) => b.const);
      if (vals.length) return vals;
    }
    return null;
  }

  /**
   * Pure structural diff between a recorded tool's inputSchema and the live page's inputSchema,
   * so an AI triaging a failure immediately knows whether the WebMCP contract changed.
   */
  function computeSchemaDiff(recordedRaw, liveRaw) {
    const rec = normalizeSchemaObj(recordedRaw);
    const live = normalizeSchemaObj(liveRaw);
    if (!rec && !live) {
      return {
        comparable: false,
        changed: false,
        addedProperties: [],
        removedProperties: [],
        addedRequired: [],
        removedRequired: [],
        changedTypes: [],
        changedEnums: [],
        summary: 'No recorded or live inputSchema available to compare.',
      };
    }
    if (!rec || !live) {
      return {
        comparable: false,
        changed: Boolean(rec !== live),
        addedProperties: [],
        removedProperties: [],
        addedRequired: [],
        removedRequired: [],
        changedTypes: [],
        changedEnums: [],
        summary: !rec
          ? 'Recorded step has no inputSchema snapshot (live schema captured for reference).'
          : 'Live tool exposed no inputSchema (recorded schema present).',
      };
    }

    const recProps = rec.properties && typeof rec.properties === 'object' ? rec.properties : {};
    const liveProps = live.properties && typeof live.properties === 'object' ? live.properties : {};
    const recKeys = new Set(Object.keys(recProps));
    const liveKeys = new Set(Object.keys(liveProps));

    const addedProperties = [...liveKeys].filter((k) => !recKeys.has(k)).sort();
    const removedProperties = [...recKeys].filter((k) => !liveKeys.has(k)).sort();

    const recReq = new Set(Array.isArray(rec.required) ? rec.required : []);
    const liveReq = new Set(Array.isArray(live.required) ? live.required : []);
    const addedRequired = [...liveReq].filter((k) => !recReq.has(k)).sort();
    const removedRequired = [...recReq].filter((k) => !liveReq.has(k)).sort();

    const changedTypes = [];
    const changedEnums = [];
    for (const key of [...recKeys].filter((k) => liveKeys.has(k)).sort()) {
      const rp = recProps[key] || {};
      const lp = liveProps[key] || {};
      const rt = rp.type || '';
      const lt = lp.type || '';
      if (rt !== lt) changedTypes.push({ key, from: rt || '(any)', to: lt || '(any)' });
      const re = extractEnumValues(rp);
      const le = extractEnumValues(lp);
      if (JSON.stringify(re) !== JSON.stringify(le)) {
        changedEnums.push({ key, from: re, to: le });
      }
    }

    const parts = [];
    if (addedProperties.length) parts.push(`added props: ${addedProperties.join(', ')}`);
    if (removedProperties.length) parts.push(`removed props: ${removedProperties.join(', ')}`);
    if (addedRequired.length) parts.push(`added required: ${addedRequired.join(', ')}`);
    if (removedRequired.length) parts.push(`removed required: ${removedRequired.join(', ')}`);
    if (changedTypes.length) parts.push(`changed types: ${changedTypes.map((c) => `${c.key} (${c.from}->${c.to})`).join(', ')}`);
    if (changedEnums.length) parts.push(`changed enums: ${changedEnums.map((c) => c.key).join(', ')}`);

    const changed = parts.length > 0;
    return {
      comparable: true,
      changed,
      addedProperties,
      removedProperties,
      addedRequired,
      removedRequired,
      changedTypes,
      changedEnums,
      summary: changed
        ? `WebMCP inputSchema changed (${parts.join('; ')}).`
        : 'WebMCP inputSchema unchanged — verify environment/auth or investigate app regression.',
    };
  }

  async function buildContractDiagnostic({ step, stepIndex, failureKind, waited, bridge }) {
    let liveToolsList = [];
    if (waited && Array.isArray(waited.availableTools)) {
      liveToolsList = waited.availableTools.slice();
    }
    let liveToolObj = waited && waited.tool && typeof waited.tool === 'object' ? waited.tool : null;
    if (bridge && typeof bridge.listTools === 'function') {
      try {
        const listed = await bridge.listTools();
        const tools = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.tools) ? listed.tools : []);
        liveToolsList = tools.map((t) => (typeof t === 'string' ? t : t && t.name)).filter(Boolean);
        const match = tools.find((t) => t && typeof t === 'object' && t.name === (step && step.toolName));
        if (match) liveToolObj = match;
      } catch (_) { /* keep waited snapshot */ }
    }

    const recordedSchema = normalizeSchemaObj(step && step.inputSchema);
    const liveSchema = normalizeSchemaObj(liveToolObj && (liveToolObj.inputSchema !== undefined ? liveToolObj.inputSchema : liveToolObj.parameters));
    const toolPresent = Boolean(liveToolObj || (step && liveToolsList.includes(step.toolName)));
    const schemaDiff = toolPresent
      ? computeSchemaDiff(recordedSchema, liveSchema)
      : {
        comparable: false,
        changed: true,
        addedProperties: [],
        removedProperties: [],
        addedRequired: [],
        removedRequired: [],
        changedTypes: [],
        changedEnums: [],
        summary: `Expected tool "${step ? step.toolName : '?'}" is not registered on the live page (available: ${liveToolsList.length ? liveToolsList.join(', ') : 'none'}).`,
      };

    return {
      stepIndex,
      toolName: step ? step.toolName : '',
      failureKind,
      toolPresent,
      liveTools: liveToolsList,
      recordedSchema,
      liveSchema,
      schemaDiff,
    };
  }

  /**
   * Polls bridge.listTools() until `toolName` is registered or timeout/abort hits.
   * Swallows transient errors while a page reloads after navigation.
   */
  async function waitForTool(bridge, toolName, {
    timeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
    pollMs = DEFAULT_POLL_MS,
    signal = null,
    sleep = defaultSleep,
  } = {}) {
    const started = Date.now();
    let lastTools = [];
    let lastError = null;

    while (true) {
      if (signal && signal.aborted) {
        return { found: false, aborted: true, waitedMs: Date.now() - started, availableTools: lastTools };
      }
      try {
        const listed = await bridge.listTools();
        const tools = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.tools) ? listed.tools : []);
        lastTools = tools.map((t) => (typeof t === 'string' ? t : t && t.name)).filter(Boolean);
        const match = tools.find((t) => (typeof t === 'string' ? t : t && t.name) === toolName);
        if (match) {
          return { found: true, tool: match, waitedMs: Date.now() - started, availableTools: lastTools };
        }
        lastError = null;
      } catch (err) {
        lastError = String((err && err.message) || err);
      }

      if (Date.now() - started >= timeoutMs) {
        return {
          found: false,
          aborted: false,
          waitedMs: Date.now() - started,
          availableTools: lastTools,
          lastError,
        };
      }
      await sleep(pollMs, signal);
    }
  }

  /**
   * Evaluates deterministic assertions without an LLM judge.
   */
  function evaluateAssertions(assertions, {
    stepResults = [],
    toolCalls = [],
    finalDom = null,
    consoleErrors = [],
    resolver = null,
  } = {}) {
    const TR = resolver || getResolver();
    const list = Array.isArray(assertions) ? assertions : [];
    const results = [];

    for (const assertion of list) {
      if (!assertion || !assertion.type) continue;

      if (assertion.type === 'expectedResultNote') {
        results.push({ assertion, ok: true, skipped: true, message: 'Expected note: ' + assertion.text });
        continue;
      }

      if (assertion.type === 'allStepsSucceeded') {
        const failed = toolCalls.filter((tc) => !tc.ok || tc.isError === true || (tc.isError !== false && looksLikeErrorOutput(tc.output)));
        const ok = toolCalls.length > 0 && failed.length === 0;
        results.push({
          assertion,
          ok,
          message: ok
            ? `All ${toolCalls.length} recorded step(s) succeeded.`
            : (toolCalls.length === 0
              ? 'No steps executed.'
              : `${failed.length} step(s) failed: ${failed.map((f) => f.name).join(', ')}.`),
        });
        continue;
      }

      if (assertion.type === 'lastResultFieldTruthy') {
        const last = stepResults.length ? stepResults[stepResults.length - 1] : null;
        const val = TR ? TR.getByPath(last, assertion.path) : (last && last[assertion.path]);
        const ok = Boolean(val);
        results.push({
          assertion,
          ok,
          message: ok
            ? `Last result field "${assertion.path}" is truthy (${JSON.stringify(val)}).`
            : `Expected last result field "${assertion.path}" to be truthy, got ${JSON.stringify(val)}.`,
        });
        continue;
      }

      if (assertion.type === 'urlIncludes') {
        const actual = String((finalDom && finalDom.url) || '');
        const expected = String(assertion.value || '');
        const ok = Boolean(expected && actual.includes(expected));
        results.push({
          assertion,
          ok,
          message: ok
            ? `Final URL includes "${expected}".`
            : `Expected final URL "${actual}" to include "${expected}".`,
        });
        continue;
      }

      if (assertion.type === 'urlMatches') {
        const actual = String((finalDom && finalDom.url) || '');
        let ok = false;
        try {
          ok = new RegExp(assertion.value, 'i').test(actual);
        } catch (_) {
          ok = false;
        }
        results.push({
          assertion,
          ok,
          message: ok
            ? `Final URL matched /${assertion.value}/.`
            : `Expected final URL "${actual}" to match /${assertion.value}/.`,
        });
        continue;
      }

      if (assertion.type === 'domTextIncludes') {
        const haystack = [
          (finalDom && finalDom.title) || '',
          ...((finalDom && Array.isArray(finalDom.headings)) ? finalDom.headings : []),
          ...((finalDom && Array.isArray(finalDom.alerts)) ? finalDom.alerts : []),
          (finalDom && finalDom.textSnippet) || '',
        ].join('\n');
        const needle = String(assertion.value || '');
        const ok = assertion.caseInsensitive !== false
          ? haystack.toLowerCase().includes(needle.toLowerCase())
          : haystack.includes(needle);
        results.push({
          assertion,
          ok,
          message: ok
            ? `Page DOM includes "${needle}".`
            : `Expected page DOM to include "${needle}".`,
        });
        continue;
      }

      if (assertion.type === 'zeroConsoleErrors') {
        const errs = (consoleErrors || []).filter((e) => !e || e.level !== 'warn');
        const ok = errs.length === 0;
        results.push({
          assertion,
          ok,
          message: ok
            ? 'Zero page console errors.'
            : `${errs.length} page console error(s) detected.`,
        });
      }
    }

    const active = results.filter((r) => !r.skipped);
    return {
      passed: active.every((r) => r.ok),
      results,
    };
  }

  /**
   * Runs every step of a RecordedWebMCPExecution deterministically with 0 AI calls.
   */
  async function runDeterministicRecording({
    recording,
    bridge,
    signal = null,
    onStepStart = null,
    onStepEnd = null,
    onGoal = null,
    options = {},
  } = {}) {
    if (!recording || !Array.isArray(recording.steps)) {
      throw new Error('Invalid recording: missing steps array.');
    }
    if (!bridge || typeof bridge.listTools !== 'function' || typeof bridge.executeTool !== 'function') {
      throw new Error('Deterministic runner requires a bridge with listTools() and executeTool().');
    }

    const resolver = options.resolver || getResolver();
    const sleep = options.sleep || defaultSleep;
    const toolTimeoutMs = typeof options.toolTimeoutMs === 'number' ? options.toolTimeoutMs : DEFAULT_TOOL_TIMEOUT_MS;
    const pollMs = typeof options.pollMs === 'number' ? options.pollMs : DEFAULT_POLL_MS;
    const startedAt = Date.now();
    const env = options.env || {};
    const stepResults = [];
    const toolCalls = [];
    let end = 'answered';
    let contractDiagnostic = null;

    const initialUrl = recording.environment && recording.environment.initialUrl;
    if (initialUrl && typeof bridge.navigate === 'function') {
      const currentUrl = typeof bridge.getTabUrl === 'function' ? await bridge.getTabUrl() : '';
      const shouldNavigate = options.resetUrl === true || (currentUrl && currentUrl !== initialUrl && !options.skipNavigate);
      if (shouldNavigate) {
        if (onGoal) onGoal(`Navigating to ${initialUrl}`);
        await bridge.navigate(initialUrl);
      }
    }

    for (let i = 0; i < recording.steps.length; i++) {
      if (signal && signal.aborted) {
        end = 'stopped';
        break;
      }

      const step = recording.steps[i];
      const stepLabel = `Replay step ${i + 1}/${recording.steps.length}: ${step.toolName}`;
      if (onGoal) onGoal(stepLabel);

      // 1. Wait deterministically for the tool to exist on the page
      const waited = await waitForTool(bridge, step.toolName, { timeoutMs: toolTimeoutMs, pollMs, signal, sleep });
      if (waited.aborted) {
        end = 'stopped';
        break;
      }
      if (!waited.found) {
        const available = waited.availableTools.length ? waited.availableTools.join(', ') : '(none)';
        const errMsg = `Error: Timed out after ${waited.waitedMs}ms waiting for WebMCP tool "${step.toolName}". Available tools: ${available}.`;
        const failedCall = {
          name: step.toolName,
          ok: false,
          ms: waited.waitedMs,
          args: step.args || {},
          output: errMsg,
          toolType: step.toolType || 'javascript',
          urlBefore: step.urlBefore || '',
          urlAfter: step.urlBefore || '',
        };
        if (onStepStart) await onStepStart(step, step.args || {}, i);
        toolCalls.push(failedCall);
        if (onStepEnd) await onStepEnd(step, failedCall, i);
        contractDiagnostic = await buildContractDiagnostic({ step, stepIndex: i, failureKind: 'tool_not_found', waited, bridge });
        break;
      }

      // 2. Resolve dynamic template arguments (correlations, dates, emails, env)
      let resolvedArgs;
      try {
        resolvedArgs = resolver
          ? resolver.resolveArgs(step.args || {}, {
            stepResults,
            env,
            now: options.now,
            stamp: options.stamp,
            allowMissingEnv: Boolean(options.allowMissingEnv),
          })
          : (step.args || {});
      } catch (err) {
        const errMsg = `Error: ${String((err && err.message) || err)}`;
        const failedCall = {
          name: step.toolName,
          ok: false,
          ms: 0,
          args: step.args || {},
          output: errMsg,
          toolType: step.toolType || 'javascript',
        };
        if (onStepStart) await onStepStart(step, step.args || {}, i);
        toolCalls.push(failedCall);
        if (onStepEnd) await onStepEnd(step, failedCall, i);
        contractDiagnostic = await buildContractDiagnostic({ step, stepIndex: i, failureKind: 'correlation_error', waited, bridge });
        break;
      }

      if (onStepStart) await onStepStart(step, resolvedArgs, i);

      // 3. Execute tool on page via bridge
      const execStarted = Date.now();
      const submitForms = step.submitForm !== undefined
        ? Boolean(step.submitForm)
        : Boolean(recording.environment && recording.environment.submitForms);

      let answer;
      try {
        answer = await bridge.executeTool({
          name: step.toolName,
          args: resolvedArgs,
          origin: waited.tool && waited.tool.origin ? waited.tool.origin : null,
          submitForms,
        });
      } catch (err) {
        answer = { result: null, error: String((err && err.message) || err), meta: null };
      }
      const ms = Date.now() - execStarted;

      if (signal && signal.aborted) {
        const stoppedCall = {
          name: step.toolName,
          ok: false,
          note: 'STOPPED',
          ms,
          args: resolvedArgs,
          output: 'Replay stopped by the user.',
        };
        toolCalls.push(stoppedCall);
        if (onStepEnd) await onStepEnd(step, stoppedCall, i);
        end = 'stopped';
        break;
      }

      if (!answer || answer.error) {
        const errText = (answer && answer.error) || 'Unknown error executing tool.';
        const failedCall = {
          name: step.toolName,
          ok: false,
          ms,
          args: resolvedArgs,
          output: 'Error: ' + errText,
          meta: (answer && answer.meta) || null,
        };
        toolCalls.push(failedCall);
        if (onStepEnd) await onStepEnd(step, failedCall, i);
        contractDiagnostic = await buildContractDiagnostic({ step, stepIndex: i, failureKind: 'tool_error', waited, bridge });
        break;
      }

      const explicitIsError = explicitMcpIsError(answer.result);
      const parsedData = parseResultData(answer.result);
      const outputText = resultToText(answer.result);
      const isError = explicitIsError !== null ? explicitIsError : looksLikeErrorOutput(outputText);
      const ok = !isError;

      stepResults[i] = parsedData;
      const callRecord = {
        name: step.toolName,
        ok,
        isError,
        ms,
        args: resolvedArgs,
        output: (explicitIsError === true && !/^Error:/i.test(outputText) ? 'Error: ' + outputText : outputText).slice(0, 25000),
        meta: (answer && answer.meta) || null,
        toolType: (answer && answer.meta && answer.meta.toolType) || step.toolType || 'javascript',
        submitForm: (answer && answer.meta && answer.meta.submitForm !== undefined) ? answer.meta.submitForm : submitForms,
        urlBefore: (answer && answer.meta && answer.meta.urlBefore) || '',
        urlAfter: (answer && answer.meta && answer.meta.urlAfter) || '',
      };
      toolCalls.push(callRecord);
      if (onStepEnd) await onStepEnd(step, callRecord, i);
      if (!ok) {
        contractDiagnostic = await buildContractDiagnostic({ step, stepIndex: i, failureKind: 'tool_error', waited, bridge });
        break;
      }
    }

    const finalDom = typeof bridge.getDomSummary === 'function'
      ? await bridge.getDomSummary().catch(() => null)
      : null;
    const pageErrors = typeof bridge.getConsoleErrors === 'function'
      ? await bridge.getConsoleErrors().catch(() => [])
      : [];

    const assertionCheck = evaluateAssertions(recording.assertions || [], {
      stepResults,
      toolCalls,
      finalDom,
      consoleErrors: pageErrors,
      resolver,
    });

    const ok = end === 'answered'
      && toolCalls.length === recording.steps.length
      && toolCalls.every((tc) => tc.ok)
      && assertionCheck.passed;

    return {
      ok,
      end,
      toolCalls,
      stepResults,
      assertionResults: assertionCheck.results,
      assertionsPassed: assertionCheck.passed,
      contractDiagnostic,
      pageErrors,
      finalDom,
      durationMs: Date.now() - startedAt,
    };
  }

  return {
    DEFAULT_TOOL_TIMEOUT_MS,
    DEFAULT_POLL_MS,
    computeSchemaDiff,
    waitForTool,
    evaluateAssertions,
    runDeterministicRecording,
  };
});
