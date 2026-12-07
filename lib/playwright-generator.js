/**
 * WebMCP Local Agent - lib/playwright-generator.js (extension pages + node)
 *
 * Deterministically compiles a RecordedWebMCPExecution (v1.0.0) JSON artifact
 * into a clean, runnable Playwright TypeScript test (.spec.ts) with:
 *   - zero LLM calls and zero `waitForTimeout`
 *   - automatic correlated step variables (`step0Data?.hotels?.[0]?.id`)
 *   - dynamic date/email helpers only when referenced
 *   - declarative form submitForms handling
 *   - URL, result, DOM, and 0 console error assertions
 */
(function (root, factory) {
  const api = factory(root);
  root.__WebMCPPlaywrightGenerator = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const FULL_TOKEN_RE = /^\{\{\s*([^{}]+?)\s*\}\}$/;
  const ANY_TOKEN_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
  const STEP_REF_RE = /^steps\.(\d+)\.result(?:\.(.+))?$/;
  const FN_RE = /^fn:([a-zA-Z0-9_]+)(?::(.*))?$/;
  const ENV_RE = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
  const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

  function slugify(text, fallback = 'webmcp-test') {
    const slug = String(text || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    return slug || fallback;
  }

  function escapeSingleQuote(str) {
    return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n');
  }

  function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }

  function stepPathToTsExpr(stepIndex, pathStr) {
    const base = `step${stepIndex}Data`;
    if (!pathStr) return base;
    const segments = String(pathStr).replace(/\[(\d+)\]/g, '.$1').replace(/^\./, '').split('.').filter(Boolean);
    let expr = base;
    for (const seg of segments) {
      if (/^\d+$/.test(seg)) {
        expr += `?.[${seg}]`;
      } else if (IDENT_RE.test(seg)) {
        expr += `?.${seg}`;
      } else {
        expr += `?.['${escapeSingleQuote(seg)}']`;
      }
    }
    return expr;
  }

  function tokenToTsExpr(rawExpr, used) {
    const expr = String(rawExpr || '').trim();
    const stepMatch = STEP_REF_RE.exec(expr);
    if (stepMatch) {
      const idx = Number(stepMatch[1]);
      used.referencedSteps.add(idx);
      return stepPathToTsExpr(idx, stepMatch[2] || '');
    }
    const fnMatch = FN_RE.exec(expr);
    if (fnMatch) {
      const name = fnMatch[1];
      const arg = fnMatch[2] !== undefined ? fnMatch[2] : '';
      if (name === 'daysFromToday') {
        used.daysFromToday = true;
        const n = Number.isFinite(Number(arg)) ? Math.trunc(Number(arg)) : 0;
        return `daysFromToday(${n})`;
      }
      if (name === 'uniqueEmail') {
        used.uniqueEmail = true;
        return `uniqueEmail('${escapeSingleQuote(arg || 'qa')}')`;
      }
      if (name === 'uuid') {
        used.crypto = true;
        return 'crypto.randomUUID()';
      }
    }
    const envMatch = ENV_RE.exec(expr);
    if (envMatch) {
      return `process.env.${envMatch[1]} ?? ''`;
    }
    return `'${escapeSingleQuote('{{' + expr + '}}')}'`;
  }

  function valueToTs(value, used, indent = 2) {
    const pad = ' '.repeat(indent);
    const innerPad = ' '.repeat(indent + 2);

    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);

    if (typeof value === 'string') {
      const full = FULL_TOKEN_RE.exec(value);
      if (full) return tokenToTsExpr(full[1], used);
      if (value.includes('{{')) {
        const tpl = value
          .replace(/\\/g, '\\\\')
          .replace(/`/g, '\\`')
          .replace(/\$\{/g, '\\${')
          .replace(ANY_TOKEN_RE, (_m, expr) => '${' + tokenToTsExpr(expr, used) + '}');
        return '`' + tpl + '`';
      }
      return `'${escapeSingleQuote(value)}'`;
    }

    if (Array.isArray(value)) {
      if (!value.length) return '[]';
      const items = value.map((v) => valueToTs(v, used, indent + 2));
      if (items.join(', ').length < 60 && !items.some((i) => i.includes('\n'))) {
        return `[${items.join(', ')}]`;
      }
      return `[\n${items.map((i) => `${innerPad}${i},`).join('\n')}\n${pad}]`;
    }

    if (typeof value === 'object') {
      const keys = Object.keys(value);
      if (!keys.length) return '{}';
      const entries = keys.map((k) => {
        const keyStr = IDENT_RE.test(k) ? k : `'${escapeSingleQuote(k)}'`;
        return `${innerPad}${keyStr}: ${valueToTs(value[k], used, indent + 2)},`;
      });
      return `{\n${entries.join('\n')}\n${pad}}`;
    }

    return `'${escapeSingleQuote(String(value))}'`;
  }

  function urlPathHint(url) {
    if (!url) return '';
    try {
      const u = new URL(url);
      return u.hash && u.hash.length > 1 ? u.hash : (u.pathname + u.search);
    } catch (_) {
      return String(url);
    }
  }

  /**
   * Generates a complete deterministic Playwright TypeScript spec (.spec.ts) from a
   * RecordedWebMCPExecution object.
   */
  function generatePlaywrightSpec(recording, options = {}) {
    if (!recording || !Array.isArray(recording.steps)) {
      throw new Error('Cannot generate Playwright spec: recording has no steps.');
    }

    const harnessImport = options.harnessImport || './helpers/webmcp-harness';
    const testTitle = recording.title || (recording.testCase && recording.testCase.title) || 'WebMCP deterministic test';
    const initialUrl = (recording.environment && recording.environment.initialUrl) || '/';

    const used = {
      daysFromToday: false,
      uniqueEmail: false,
      crypto: false,
      referencedSteps: new Set(),
    };

    // Pre-pass: serialize step args to know which helpers & step data variables are referenced
    const serializedSteps = recording.steps.map((step) => ({
      step,
      argsTs: valueToTs(step.args || {}, used, 4),
    }));

    const assertions = Array.isArray(recording.assertions) ? recording.assertions : [];
    const lastIndex = recording.steps.length - 1;
    const needsLastStepData = assertions.some((a) => a && a.type === 'lastResultFieldTruthy') && lastIndex >= 0;
    if (needsLastStepData) used.referencedSteps.add(lastIndex);

    const lines = [
      `// Generated deterministically by WebMCP Local Agent (schema v${recording.schemaVersion || '1.0.0'})`,
      `// Source: ${recording.recordedAt || new Date().toISOString()} | Zero LLM calls required in CI`,
      `import { test, expect } from '@playwright/test';`,
    ];

    if (used.crypto) {
      lines.push(`import crypto from 'node:crypto';`);
    }
    lines.push(`import { createWebMcpHarness } from '${escapeSingleQuote(harnessImport)}';`);

    if (used.daysFromToday) {
      lines.push(
        '',
        'function daysFromToday(offsetDays: number): string {',
        '  const d = new Date();',
        '  d.setUTCDate(d.getUTCDate() + offsetDays);',
        '  return d.toISOString().slice(0, 10);',
        '}'
      );
    }

    if (used.uniqueEmail) {
      lines.push(
        '',
        'function uniqueEmail(prefix: string): string {',
        '  return `${prefix}+${Date.now()}@example.test`;',
        '}'
      );
    }

    lines.push('');
    if (recording.testCase && recording.testCase.expectedResult) {
      lines.push(`// Expected Result: ${String(recording.testCase.expectedResult).replace(/\r?\n/g, ' ')}`);
    }

    lines.push(`test('${escapeSingleQuote(testTitle)}', async ({ page }) => {`);
    lines.push('  const consoleErrors: string[] = [];');
    lines.push('  page.on(\'pageerror\', (err) => consoleErrors.push(err.message));');
    lines.push('  page.on(\'console\', (msg) => {');
    lines.push('    if (msg.type() === \'error\') consoleErrors.push(msg.text());');
    lines.push('  });');
    lines.push('');
    lines.push('  const mcp = createWebMcpHarness(page);');
    lines.push(`  await page.goto('${escapeSingleQuote(initialUrl)}');`);
    lines.push('');

    serializedSteps.forEach(({ step, argsTs }, idx) => {
      const kindLabel = step.toolType === 'declarative' ? 'declarative form' : 'javascript tool';
      lines.push(`  // Step ${idx + 1}: ${step.toolName} (${kindLabel})`);
      lines.push(`  await mcp.waitForTool('${escapeSingleQuote(step.toolName)}');`);

      const callOpts = step.toolType === 'declarative'
        ? `, { submitForms: ${Boolean(step.submitForm)} }`
        : '';
      const resVar = `step${idx}Res`;
      lines.push(`  const ${resVar} = await mcp.callTool('${escapeSingleQuote(step.toolName)}', ${argsTs}${callOpts});`);
      lines.push(`  expect(${resVar}.isError, '${escapeSingleQuote(step.toolName)} should succeed').toBe(false);`);

      if (used.referencedSteps.has(idx)) {
        lines.push(`  const step${idx}Data: any = ${resVar}.data;`);
      }

      if (step.urlBefore && step.urlAfter && step.urlBefore !== step.urlAfter) {
        const frag = urlPathHint(step.urlAfter);
        if (frag) {
          lines.push(`  await expect(page).toHaveURL(/${escapeRegex(frag)}/);`);
        }
      }
      lines.push('');
    });

    // Final assertions
    lines.push('  // Final deterministic assertions');
    for (const a of assertions) {
      if (!a || !a.type) continue;
      if (a.type === 'lastResultFieldTruthy' && lastIndex >= 0) {
        lines.push(`  expect(${stepPathToTsExpr(lastIndex, a.path)}).toBeTruthy();`);
      } else if (a.type === 'urlIncludes' && a.value) {
        lines.push(`  await expect(page).toHaveURL(/${escapeRegex(a.value)}/);`);
      } else if (a.type === 'urlMatches' && a.value) {
        lines.push(`  await expect(page).toHaveURL(/${a.value}/i);`);
      } else if (a.type === 'domTextIncludes' && a.value) {
        lines.push(`  await expect(page.getByText(/${escapeRegex(a.value)}/${a.caseInsensitive !== false ? 'i' : ''}).first()).toBeVisible();`);
      } else if (a.type === 'expectedResultNote' && a.text) {
        lines.push(`  // Catalog Expected Result: ${String(a.text).replace(/\r?\n/g, ' ')}`);
      }
    }
    lines.push('  expect(consoleErrors, \'Page must emit zero console errors\').toEqual([]);');
    lines.push('});');
    lines.push('');

    return lines.join('\n');
  }

  return {
    slugify,
    stepPathToTsExpr,
    generatePlaywrightSpec,
  };
});
