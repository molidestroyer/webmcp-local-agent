/**
 * WebMCP Local Agent - lib/trace-exporter.js (extension pages + node)
 *
 * Compiles raw AI agent turns/tool calls into a compact, deterministic
 * RecordedWebMCPExecution (v1.0.0) JSON artifact:
 *   1. Prunes built-in `wait`, cancelled/stopped calls, and recovered failures.
 *   2. Detects value correlations from prior tool outputs to later tool args
 *      and rewrites them as CSP-safe {{steps.N.result.path}} tokens.
 *   3. Parameterizes volatile inputs (ISO dates -> daysFromToday, emails -> uniqueEmail)
 *      and redacts secrets (-> {{env:TEST_...}}).
 *   4. Derives deterministic assertions (tool outcomes, URL, result fields,
 *      DOM summary, zero console errors).
 */
(function (root, factory) {
  const api = factory();
  root.__WebMCPTraceExporter = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SCHEMA_VERSION = '1.0.0';
  const SECRET_KEY_RE = /password|passwd|pwd|secret|token|apikey|api_key|authorization|bearer|credit_?card|cvv/i;
  const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const EMAIL_RE = /^([a-zA-Z0-9._%+-]+)@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  const TRIVIAL_STRINGS = new Set(['true', 'false', 'null', 'none', 'done', 'success', 'failed', 'error', 'paris', 'london', 'spain', 'madrid', 'barcelona']);
  const PREFERRED_RESULT_FIELDS = ['bookingId', 'reservationId', 'orderId', 'contactId', 'featureId', 'id', 'submitted', 'confirmed', 'success', 'status'];

  function cloneJson(value) {
    if (value === undefined) return undefined;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_) {
      return value;
    }
  }

  function classifyCall(tc) {
    if (!tc) return 'failed';
    if (tc.note === 'STOPPED') return 'stopped';
    if (tc.note === 'CANCELLED') return 'cancelled';
    if (tc.ok === false || tc.isError === true) return 'failed';
    if (tc.output && typeof tc.output === 'object' && tc.output.isError === true) return 'failed';
    if (tc.isError === false) {
      const textOk = typeof tc.output === 'string' ? tc.output : '';
      return /\bNOT submitted\b/i.test(textOk) ? 'unsubmitted' : 'ok';
    }
    const text = String(tc.output || '');
    if (/^Error:/.test(text) || /\b(FAILED|ERROR)\b/.test(text)) return 'failed';
    if (/\bNOT submitted\b/i.test(text)) return 'unsubmitted';
    return 'ok';
  }

  function parseOutputData(output) {
    if (output === undefined || output === null) return null;
    if (typeof output === 'object') {
      if (!Array.isArray(output) && Array.isArray(output.content)) {
        const texts = output.content
          .filter((b) => b && typeof b === 'object' && typeof b.text === 'string')
          .map((b) => b.text);
        if (texts.length) return parseOutputData(texts.join('\n'));
      }
      return cloneJson(output);
    }
    const text = String(output).trim();
    if (!text) return '';
    if ((text[0] === '{' && text[text.length - 1] === '}') || (text[0] === '[' && text[text.length - 1] === ']')) {
      try {
        return JSON.parse(text);
      } catch (_) { /* keep string */ }
    }
    return text;
  }

  /**
   * Removes control calls (`wait`, stopped, cancelled) and collapses failed calls
   * that were later recovered by a successful call to the same tool.
   */
  function pruneToolCalls(rawCalls, { keepErrors = false } = {}) {
    const list = Array.isArray(rawCalls) ? rawCalls.filter(Boolean) : [];
    const classified = list.map((tc, idx) => ({ tc, idx, outcome: classifyCall(tc) }));
    const kept = [];

    for (let i = 0; i < classified.length; i++) {
      const cur = classified[i];
      if (cur.tc.name === 'wait') continue;
      if (cur.outcome === 'stopped' || cur.outcome === 'cancelled') continue;
      if (!keepErrors && cur.outcome === 'failed') {
        const recoveredLater = classified.some((later, j) =>
          j > i && later.tc.name === cur.tc.name && (later.outcome === 'ok' || later.outcome === 'unsubmitted')
        );
        if (recoveredLater) continue;
      }
      kept.push(cur);
    }

    return {
      pruned: kept.map((item) => item.tc),
      droppedCount: list.length - kept.length,
    };
  }

  function isCorrelatablePrimitive(val) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length < 4 || trimmed.length > 120) return false;
      if (TRIVIAL_STRINGS.has(trimmed.toLowerCase())) return false;
      if (ISO_DATE_RE.test(trimmed) || EMAIL_RE.test(trimmed)) return false;
      return true;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return Math.abs(val) >= 100;
    }
    return false;
  }

  function flattenResultValues(data, prefix = '', out = []) {
    if (data === null || data === undefined) return out;
    if (typeof data !== 'object') {
      if (isCorrelatablePrimitive(data)) {
        out.push({ path: prefix, value: data });
      }
      return out;
    }
    if (Array.isArray(data)) {
      const cap = Math.min(data.length, 50);
      for (let i = 0; i < cap; i++) {
        flattenResultValues(data[i], prefix ? `${prefix}.${i}` : String(i), out);
      }
      return out;
    }
    for (const key of Object.keys(data)) {
      if (SECRET_KEY_RE.test(key)) continue;
      flattenResultValues(data[key], prefix ? `${prefix}.${key}` : key, out);
    }
    return out;
  }

  function computeDayOffset(dateStr, refDateInput) {
    const m = ISO_DATE_RE.exec(dateStr);
    if (!m) return null;
    const targetMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const ref = refDateInput instanceof Date
      ? refDateInput
      : (refDateInput ? new Date(refDateInput) : new Date());
    if (Number.isNaN(ref.getTime())) return null;
    const refMs = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
    return Math.round((targetMs - refMs) / 86400000);
  }

  function envNameForKey(key) {
    return 'TEST_' + String(key || 'SECRET').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  }

  function normalizeArgsForReplay(args, {
    priorIndex = [],
    recordedAt,
    sanitizeSecrets = true,
    parameterizeDates = true,
    parameterizeEmails = true,
    correlations = [],
    pathPrefix = '',
  } = {}) {
    if (args === null || args === undefined) return args;
    if (Array.isArray(args)) {
      return args.map((item, i) => normalizeArgsForReplay(item, {
        priorIndex,
        recordedAt,
        sanitizeSecrets,
        parameterizeDates,
        parameterizeEmails,
        correlations,
        pathPrefix: pathPrefix ? `${pathPrefix}.${i}` : String(i),
      }));
    }
    if (typeof args === 'object') {
      const out = {};
      for (const key of Object.keys(args)) {
        const argPath = pathPrefix ? `${pathPrefix}.${key}` : key;
        const val = args[key];
        if (sanitizeSecrets && SECRET_KEY_RE.test(key) && val !== undefined && val !== null && val !== '') {
          out[key] = `{{env:${envNameForKey(key)}}}`;
          continue;
        }
        out[key] = normalizeArgsForReplay(val, {
          priorIndex,
          recordedAt,
          sanitizeSecrets,
          parameterizeDates,
          parameterizeEmails,
          correlations,
          pathPrefix: argPath,
        });
      }
      return out;
    }

    // Primitive value: check correlation first (prefer most recent prior step)
    if (isCorrelatablePrimitive(args)) {
      for (let i = priorIndex.length - 1; i >= 0; i--) {
        const candidate = priorIndex[i];
        if (candidate.value === args) {
          correlations.push({
            argPath: pathPrefix,
            fromStepIndex: candidate.stepIndex,
            resultPath: candidate.path,
            sampleValue: args,
          });
          return candidate.path
            ? `{{steps.${candidate.stepIndex}.result.${candidate.path}}}`
            : `{{steps.${candidate.stepIndex}.result}}`;
        }
      }
    }

    if (typeof args === 'string') {
      if (parameterizeDates && ISO_DATE_RE.test(args)) {
        const offset = computeDayOffset(args, recordedAt);
        if (offset !== null) return `{{fn:daysFromToday:${offset}}}`;
      }
      if (parameterizeEmails) {
        const em = EMAIL_RE.exec(args);
        if (em) {
          const baseLocal = em[1].split('+')[0].replace(/[^a-zA-Z0-9._-]+/g, '').slice(0, 24) || 'qa';
          return `{{fn:uniqueEmail:${baseLocal}}}`;
        }
      }
    }

    return args;
  }

  function compactUrlFragment(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url);
      if (u.hash && u.hash.length > 1) return u.hash;
      return u.pathname + u.search;
    } catch (_) {
      return url;
    }
  }

  function deriveAssertions({ steps, initialUrl, finalUrl, finalDomSummary, testCase }) {
    const assertions = [{ type: 'allStepsSucceeded' }];

    const lastStep = steps.length ? steps[steps.length - 1] : null;
    if (lastStep && lastStep.resultSample && typeof lastStep.resultSample === 'object' && !Array.isArray(lastStep.resultSample)) {
      for (const key of PREFERRED_RESULT_FIELDS) {
        const val = lastStep.resultSample[key];
        if (val !== undefined && val !== null && val !== false && val !== '') {
          assertions.push({ type: 'lastResultFieldTruthy', path: key });
          break;
        }
      }
    }

    const effectiveFinalUrl = finalUrl || (lastStep && lastStep.urlAfter) || '';
    if (effectiveFinalUrl && initialUrl && effectiveFinalUrl !== initialUrl) {
      const frag = compactUrlFragment(effectiveFinalUrl);
      if (frag && frag !== '/') {
        assertions.push({ type: 'urlIncludes', value: frag });
      }
    }

    if (finalDomSummary && Array.isArray(finalDomSummary.headings) && finalDomSummary.headings.length) {
      const heading = String(finalDomSummary.headings[0] || '').trim();
      if (heading.length >= 3 && heading.length <= 120) {
        assertions.push({ type: 'domTextIncludes', value: heading, caseInsensitive: true });
      }
    }

    assertions.push({ type: 'zeroConsoleErrors' });

    if (testCase && typeof testCase.expectedResult === 'string' && testCase.expectedResult.trim()) {
      assertions.push({ type: 'expectedResultNote', text: testCase.expectedResult.trim() });
    }

    return assertions;
  }

  function recordingStorageKey(suiteId, testCaseId) {
    const s = String(suiteId || '').trim();
    const c = String(testCaseId || '').trim();
    if (s && c) return `${s}::${c}`;
    return c || s || 'default';
  }

  /**
   * Compiles one turn or a full conversation's turns into a RecordedWebMCPExecution (v1.0.0).
   */
  function compileExecutionToRecording({
    session = null,
    turns = [],
    turn = null,
    testCase = null,
    consoleLogs = [],
    domSummary = null,
    submitForms = undefined,
    options = {},
  } = {}) {
    const turnList = turn ? [turn] : (Array.isArray(turns) ? turns.filter(Boolean) : []);
    const recordedAt = options.recordedAt || new Date().toISOString();

    const rawCalls = [];
    for (const t of turnList) {
      if (Array.isArray(t.toolCalls)) {
        for (const tc of t.toolCalls) rawCalls.push(tc);
      }
    }

    const { pruned, droppedCount } = pruneToolCalls(rawCalls, {
      keepErrors: Boolean(options.keepErrors),
    });

    const priorIndex = [];
    const steps = [];

    pruned.forEach((tc, index) => {
      const parsedResult = parseOutputData(tc.output);
      const outcome = classifyCall(tc);
      const correlations = [];
      const rawArgs = tc.args && typeof tc.args === 'object' ? cloneJson(tc.args) : {};
      const parameterizedArgs = normalizeArgsForReplay(rawArgs, {
        priorIndex,
        recordedAt,
        sanitizeSecrets: options.sanitizeSecrets !== false,
        parameterizeDates: options.parameterizeDates !== false,
        parameterizeEmails: options.parameterizeEmails !== false,
        correlations,
      });

      const meta = tc.meta && typeof tc.meta === 'object' ? tc.meta : {};
      const toolType = tc.toolType || meta.toolType || 'javascript';
      const submitForm = Boolean(
        tc.submitForm !== undefined ? tc.submitForm
          : meta.submitForm !== undefined ? meta.submitForm
            : (toolType === 'declarative' && Boolean(submitForms))
      );
      const urlBefore = tc.urlBefore || meta.urlBefore || '';
      const urlAfter = tc.urlAfter || meta.urlAfter || urlBefore;

      steps.push({
        index,
        toolName: String(tc.name || ''),
        toolType,
        frameUrl: tc.frameUrl || meta.frameUrl || urlBefore || '',
        submitForm,
        args: parameterizedArgs,
        rawArgsSample: rawArgs,
        resultSample: parsedResult,
        isError: outcome === 'failed',
        unsubmitted: outcome === 'unsubmitted',
        urlBefore,
        urlAfter,
        durationMs: typeof tc.ms === 'number' ? Math.round(tc.ms) : (typeof meta.durationMs === 'number' ? Math.round(meta.durationMs) : 0),
        ...(meta.inputSchema ? { inputSchema: cloneJson(meta.inputSchema) } : {}),
        ...(correlations.length ? { correlations } : {}),
      });

      // Index this step's output primitives for correlation with subsequent steps
      if (outcome !== 'failed' && parsedResult !== null && parsedResult !== undefined) {
        const flat = flattenResultValues(parsedResult);
        for (const entry of flat) {
          priorIndex.push({ stepIndex: index, path: entry.path, value: entry.value });
        }
      }
    });

    const firstTurn = turnList[0] || {};
    const lastTurn = turnList[turnList.length - 1] || {};
    const initialUrl = (steps[0] && steps[0].urlBefore)
      || firstTurn.initialUrl
      || firstTurn.tabUrl
      || (session && session.url)
      || '';
    const finalDom = domSummary || lastTurn.finalDomSummary || null;
    const finalUrl = (finalDom && finalDom.url)
      || (steps.length && steps[steps.length - 1].urlAfter)
      || lastTurn.tabUrl
      || initialUrl;

    const effectiveTestCase = testCase || lastTurn.testCase || firstTurn.testCase || null;
    const title = (effectiveTestCase && effectiveTestCase.title)
      || (session && session.title)
      || firstTurn.userPrompt
      || firstTurn.request
      || 'Recorded WebMCP flow';

    const effectiveSubmitForms = submitForms !== undefined
      ? Boolean(submitForms)
      : Boolean(lastTurn.submitForms || steps.some((s) => s.submitForm));

    const errorLines = [];
    for (const t of turnList) {
      for (const e of (t.errors || [])) {
        if (e && e.level !== 'warn' && e.text) errorLines.push(String(e.text));
      }
    }
    for (const e of (consoleLogs || [])) {
      if (e && e.level !== 'warn' && e.text && !errorLines.includes(String(e.text))) {
        errorLines.push(String(e.text));
      }
    }

    const lastVerdictRaw = String(lastTurn.verdict || '');
    const verdict = /^ok\b/i.test(lastVerdictRaw)
      ? 'pass'
      : (/^fail\b/i.test(lastVerdictRaw) ? 'fail' : (steps.length && steps.every((s) => !s.isError) ? 'pass' : 'inconclusive'));

    const assertions = deriveAssertions({
      steps,
      initialUrl,
      finalUrl,
      finalDomSummary: finalDom,
      testCase: effectiveTestCase,
    });

    return {
      schemaVersion: SCHEMA_VERSION,
      recordingId: 'rec-' + Date.now(),
      suiteId: effectiveTestCase && effectiveTestCase.suiteId ? String(effectiveTestCase.suiteId) : '',
      testCaseId: effectiveTestCase && effectiveTestCase.id ? String(effectiveTestCase.id) : '',
      title: String(title).slice(0, 140),
      recordedAt,
      sourceMode: lastTurn.mode === 'replay-0ai' ? 'replay-0ai' : 'ai-agent',
      ...(effectiveTestCase ? {
        testCase: {
          id: effectiveTestCase.id || '',
          suiteId: effectiveTestCase.suiteId || '',
          title: effectiveTestCase.title || title,
          prompt: effectiveTestCase.prompt || '',
          expectedResult: effectiveTestCase.expectedResult || '',
        },
      } : {}),
      environment: {
        initialUrl,
        viewport: (finalDom && finalDom.viewport) || { width: 1280, height: 800 },
        submitForms: effectiveSubmitForms,
      },
      steps,
      rawStepsCount: rawCalls.length,
      prunedCount: droppedCount,
      assertions,
      outcome: {
        verdict,
        finalUrl,
        finalDomSummary: finalDom ? {
          url: finalDom.url || finalUrl,
          title: finalDom.title || '',
          headings: Array.isArray(finalDom.headings) ? finalDom.headings : [],
          alerts: Array.isArray(finalDom.alerts) ? finalDom.alerts : [],
          textSnippet: String(finalDom.textSnippet || '').slice(0, 600),
        } : null,
        consoleErrors: errorLines,
      },
    };
  }

  return {
    SCHEMA_VERSION,
    SECRET_KEY_RE,
    classifyCall,
    parseOutputData,
    pruneToolCalls,
    computeDayOffset,
    deriveAssertions,
    recordingStorageKey,
    compileExecutionToRecording,
  };
});
