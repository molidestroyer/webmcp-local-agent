/**
 * WebMCP Local Agent - lib/lean-context.js (side panel + node)
 *
 * What the model is re-sent on every call. A tool result goes into the history once and is
 * then re-read by every later call of the conversation, so its size is paid again and again:
 * in a 23-call capture the re-sent tool results alone were ~242k input tokens. Two pure
 * helpers, both tested:
 *
 * - compactToolResult(): the text the MODEL gets for a tool result. JSON is minified and
 *   stripped of empty values (null, "", [], {}); very long strings and an oversized total
 *   are cut with an explicit marker, never silently. The tool card, History, the trace and
 *   the 0-AI recording keep the full result: only the copy in the conversation is lean.
 *   It is computed once, when the result is appended, and never rewritten afterwards, so
 *   the history stays append-only and the provider's prefix cache keeps matching.
 *
 * - createToolSettler(): decides, from successive reads of the page's tool list, when the
 *   page has finished publishing the next view's tools. Before 0.9.7 two identical reads
 *   250 ms apart counted as settled, so an editor that registered its tools 400 ms later was
 *   handed to the model as "no tools yet" and the model spent calls on `wait`.
 */
(function (root, factory) {
  const api = factory();
  root.__WebMCPLeanContext = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** ~2k tokens. A result above this is almost always a dump, not an answer. */
  const MAX_RESULT_CHARS = 8000;
  /** One field longer than this is a blob (HTML, base64, a log): keep its start. */
  const MAX_STRING_CHARS = 1500;

  function isEmpty(value) {
    if (value === null || value === undefined) return true;
    if (typeof value === 'string') return value.trim() === '';
    if (Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') return Object.keys(value).length === 0;
    return false;
  }

  /** Drops empty values and cuts blobs. `false` and `0` are values, never dropped. */
  function prune(value, maxString) {
    if (typeof value === 'string') {
      return value.length > maxString
        ? value.slice(0, maxString) + `…[+${value.length - maxString} chars cut]`
        : value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => prune(item, maxString)).filter((item) => !isEmpty(item));
    }
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        const lean = prune(item, maxString);
        if (!isEmpty(lean)) out[key] = lean;
      }
      return out;
    }
    return value;
  }

  function parseJson(text) {
    const trimmed = text.trim();
    if (!/^[[{]/.test(trimmed)) return undefined;
    try { return JSON.parse(trimmed); } catch (_) { return undefined; }
  }

  /**
   * The model's copy of one tool result. Keeps a leading "Error: " exactly as it came:
   * the turn report and the model both key on it.
   */
  function compactToolResult(text, options = {}) {
    const maxChars = options.maxChars > 0 ? options.maxChars : MAX_RESULT_CHARS;
    const maxString = options.maxString > 0 ? options.maxString : MAX_STRING_CHARS;
    let out = String(text === undefined || text === null ? '' : text);

    const prefix = /^Error:\s*/i.test(out) ? out.match(/^Error:\s*/i)[0] : '';
    const body = out.slice(prefix.length);
    const parsed = parseJson(body);
    if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
      const lean = prune(parsed, maxString);
      out = prefix + JSON.stringify(isEmpty(lean) ? parsed : lean);
    } else {
      // Plain text: trailing spaces and runs of blank lines are pure cost.
      out = prefix + body.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    }

    if (out.length > maxChars) {
      const cut = out.length - maxChars;
      out = out.slice(0, maxChars)
        + `…[result truncated: ${cut} more chars not shown. If you need them, call a more specific tool or filter.]`;
    }
    return out;
  }

  const SETTLE_DEFAULTS = {
    /** Reads must stay identical this long after the last change. */
    quietMs: 500,
    /** With no sign of a view change, how long to watch for one to start. */
    graceMs: 750,
    /** Never hold the agent longer than this. */
    maxMs: 6000,
  };

  /**
   * Feed it each read: `observe({ signature, count, loading, url, at })`. It answers
   * `{ done: false }` or `{ done: true, reason }` with reason `unchanged` (no view change
   * started), `settled` (a change happened and went quiet with tools on the page) or
   * `timeout`.
   *
   * A view change is under way when the tool signature or the URL differs from before the
   * round, or the tab is loading. While it is, an empty list is never "settled": the old
   * view unregistered and the new one has not registered yet.
   */
  function createToolSettler(before = {}, options = {}) {
    const opts = { ...SETTLE_DEFAULTS, ...options };
    const start = { signature: before.signature, url: before.url, count: before.count || 0 };
    let startedAt = null;
    let transition = false;
    let lastSignature = null;
    let lastChangeAt = null;

    function observe({ signature, count = 0, loading = false, url, at }) {
      if (startedAt === null) startedAt = at;
      const elapsed = at - startedAt;
      if (signature !== start.signature || (url && start.url && url !== start.url) || loading) {
        transition = true;
      }
      if (lastSignature === null || signature !== lastSignature) {
        lastSignature = signature;
        lastChangeAt = at;
      }
      if (elapsed >= opts.maxMs) return { done: true, reason: 'timeout' };
      if (!transition) {
        return elapsed >= opts.graceMs ? { done: true, reason: 'unchanged' } : { done: false };
      }
      const waitingForNewView = loading || (count === 0 && start.count > 0);
      if (waitingForNewView) return { done: false };
      return at - lastChangeAt >= opts.quietMs ? { done: true, reason: 'settled' } : { done: false };
    }

    return { observe };
  }

  return { MAX_RESULT_CHARS, MAX_STRING_CHARS, SETTLE_DEFAULTS, compactToolResult, createToolSettler };
});
