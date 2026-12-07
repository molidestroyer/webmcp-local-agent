/**
 * WebMCP Local Agent - lib/template-resolver.js (extension pages + node)
 *
 * CSP-safe (zero eval / new Function) declarative template resolver for
 * deterministic 0-AI replays. Resolves:
 *   - {{steps.<idx>.result.<dot.path>}}  (with numeric array indices)
 *   - {{fn:daysFromToday:<offset>}}      (YYYY-MM-DD)
 *   - {{fn:uniqueEmail:<prefix>}}        (<prefix>+<stamp>@example.test)
 *   - {{fn:uuid}}                        (RFC-4122 v4 UUID)
 *   - {{env:<VAR_NAME>}}                 (reads context.env[VAR_NAME])
 */
(function (root, factory) {
  const api = factory();
  root.__WebMCPTemplateResolver = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FULL_TOKEN_RE = /^\{\{\s*([^{}]+?)\s*\}\}$/;
  const ANY_TOKEN_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
  const STEP_REF_RE = /^steps\.(\d+)\.result(?:\.(.+))?$/;
  const FN_RE = /^fn:([a-zA-Z0-9_]+)(?::(.*))?$/;
  const ENV_RE = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;

  class CorrelationResolutionError extends Error {
    constructor(message, details = {}) {
      super(message);
      this.name = 'CorrelationResolutionError';
      this.code = details.code || 'CORRELATION_MISSING';
      this.token = details.token || '';
      this.stepIndex = details.stepIndex;
      this.path = details.path || '';
    }
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function daysFromToday(offsetDays = 0, nowInput) {
    const base = nowInput instanceof Date
      ? new Date(nowInput.getTime())
      : (typeof nowInput === 'number' || typeof nowInput === 'string' ? new Date(nowInput) : new Date());
    const offset = Number.isFinite(Number(offsetDays)) ? Math.trunc(Number(offsetDays)) : 0;
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + offset));
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }

  function uniqueEmail(prefix = 'qa', stampInput) {
    const clean = String(prefix || 'qa').toLowerCase().replace(/[^a-z0-9._-]+/g, '').slice(0, 32) || 'qa';
    const stamp = stampInput !== undefined && stampInput !== null ? String(stampInput) : String(Date.now());
    return `${clean}+${stamp}@example.test`;
  }

  function makeUuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : ((r & 0x3) | 0x8);
      return v.toString(16);
    });
  }

  /**
   * Splits a dot/bracket path such as "hotels[0].id" or "hotels.0.id" into segments.
   */
  function splitPath(pathStr) {
    if (!pathStr || typeof pathStr !== 'string') return [];
    const normalized = pathStr.replace(/\[(\d+)\]/g, '.$1').replace(/^\./, '');
    return normalized.split('.').filter(Boolean);
  }

  /**
   * Safely walks an object/array by dot/bracket path without eval.
   */
  function getByPath(obj, pathStr) {
    if (!pathStr) return obj;
    const segments = splitPath(pathStr);
    let cur = obj;
    for (const seg of segments) {
      if (cur === null || cur === undefined) return undefined;
      if (Array.isArray(cur)) {
        if (!/^\d+$/.test(seg)) return undefined;
        cur = cur[Number(seg)];
      } else if (typeof cur === 'object') {
        if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
        cur = cur[seg];
      } else {
        return undefined;
      }
    }
    return cur;
  }

  function parseToken(rawExpr) {
    const expr = String(rawExpr || '').trim();
    const stepMatch = STEP_REF_RE.exec(expr);
    if (stepMatch) {
      return {
        kind: 'step',
        stepIndex: Number(stepMatch[1]),
        path: stepMatch[2] || '',
        raw: expr,
      };
    }
    const fnMatch = FN_RE.exec(expr);
    if (fnMatch) {
      return {
        kind: 'fn',
        name: fnMatch[1],
        arg: fnMatch[2] !== undefined ? fnMatch[2] : '',
        raw: expr,
      };
    }
    const envMatch = ENV_RE.exec(expr);
    if (envMatch) {
      return {
        kind: 'env',
        name: envMatch[1],
        raw: expr,
      };
    }
    return { kind: 'unknown', raw: expr };
  }

  function evaluateToken(rawExpr, context = {}) {
    const parsed = parseToken(rawExpr);
    const tokenText = `{{${rawExpr}}}`;

    if (parsed.kind === 'step') {
      const results = context.stepResults || {};
      const hasStep = Array.isArray(results)
        ? parsed.stepIndex < results.length && results[parsed.stepIndex] !== undefined
        : Object.prototype.hasOwnProperty.call(results, parsed.stepIndex);
      if (!hasStep) {
        throw new CorrelationResolutionError(
          `Cannot resolve ${tokenText}: step ${parsed.stepIndex} has no recorded result.`,
          { code: 'STEP_NOT_FOUND', token: tokenText, stepIndex: parsed.stepIndex, path: parsed.path }
        );
      }
      const root = results[parsed.stepIndex];
      const val = getByPath(root, parsed.path);
      if (val === undefined) {
        throw new CorrelationResolutionError(
          `Cannot resolve ${tokenText}: path "${parsed.path}" was undefined in step ${parsed.stepIndex} result.`,
          { code: 'CORRELATION_MISSING', token: tokenText, stepIndex: parsed.stepIndex, path: parsed.path }
        );
      }
      return val;
    }

    if (parsed.kind === 'fn') {
      if (parsed.name === 'daysFromToday') {
        return daysFromToday(parsed.arg || 0, context.now);
      }
      if (parsed.name === 'uniqueEmail') {
        return uniqueEmail(parsed.arg || 'qa', context.stamp);
      }
      if (parsed.name === 'uuid') {
        return typeof context.uuid === 'function' ? context.uuid() : makeUuid();
      }
      throw new CorrelationResolutionError(
        `Unknown template function "${parsed.name}" in ${tokenText}.`,
        { code: 'UNKNOWN_FUNCTION', token: tokenText }
      );
    }

    if (parsed.kind === 'env') {
      const env = context.env || {};
      if (Object.prototype.hasOwnProperty.call(env, parsed.name) && env[parsed.name] !== undefined) {
        return env[parsed.name];
      }
      if (context.allowMissingEnv) return '';
      throw new CorrelationResolutionError(
        `Missing environment variable "${parsed.name}" for ${tokenText}.`,
        { code: 'ENV_MISSING', token: tokenText, path: parsed.name }
      );
    }

    throw new CorrelationResolutionError(
      `Unsupported template expression ${tokenText}.`,
      { code: 'UNSUPPORTED_TOKEN', token: tokenText }
    );
  }

  function resolveString(str, context) {
    const full = FULL_TOKEN_RE.exec(str);
    if (full) {
      return evaluateToken(full[1], context);
    }
    if (!str.includes('{{')) return str;
    return str.replace(ANY_TOKEN_RE, (_match, expr) => {
      const resolved = evaluateToken(expr, context);
      if (resolved === null || resolved === undefined) return '';
      if (typeof resolved === 'object') return JSON.stringify(resolved);
      return String(resolved);
    });
  }

  function resolveValue(value, context = {}) {
    if (typeof value === 'string') return resolveString(value, context);
    if (Array.isArray(value)) return value.map((item) => resolveValue(item, context));
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value)) {
        out[key] = resolveValue(value[key], context);
      }
      return out;
    }
    return value;
  }

  function resolveArgs(argsTemplate, context = {}) {
    if (!argsTemplate || typeof argsTemplate !== 'object' || Array.isArray(argsTemplate)) {
      return {};
    }
    return resolveValue(argsTemplate, context);
  }

  return {
    FULL_TOKEN_RE,
    ANY_TOKEN_RE,
    CorrelationResolutionError,
    daysFromToday,
    uniqueEmail,
    makeUuid,
    splitPath,
    getByPath,
    parseToken,
    resolveValue,
    resolveArgs,
  };
});
