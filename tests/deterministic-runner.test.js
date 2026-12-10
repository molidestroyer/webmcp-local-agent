'use strict';

const test = require('node:test');
const assert = require('node:assert');
const DRN = require('../lib/deterministic-runner.js');

const instantSleep = () => Promise.resolve();

test('runs a multi-step recording with 0 AI, polling until tools appear and correlating outputs', async () => {
  const executed = [];
  let listCalls = 0;

  const bridge = {
    getTabUrl: async () => 'https://demo.test/#/home',
    navigate: async () => {},
    listTools: async () => {
      listCalls++;
      // Simulate SPA mounting delay: confirm_booking appears only after search_hotels ran and 2 polls elapsed
      if (executed.length === 0) return [{ name: 'search_hotels', origin: 'https://demo.test' }];
      if (listCalls < 3) return []; // transient reload / mounting state
      return [{ name: 'confirm_booking', origin: 'https://demo.test' }];
    },
    executeTool: async ({ name, args, submitForms }) => {
      executed.push({ name, args, submitForms });
      if (name === 'search_hotels') {
        return {
          result: JSON.stringify({ hotels: [{ id: 'HTL-777', price: 320 }] }),
          error: null,
          meta: { toolType: 'javascript', urlBefore: 'https://demo.test/#/home', urlAfter: 'https://demo.test/#/book' },
        };
      }
      return {
        result: JSON.stringify({ submitted: true, bookingId: 'BK-900' }),
        error: null,
        meta: { toolType: 'declarative', submitForm: true, urlBefore: 'https://demo.test/#/book', urlAfter: 'https://demo.test/#/confirmed' },
      };
    },
    getDomSummary: async () => ({
      url: 'https://demo.test/#/confirmed',
      title: 'Confirmed',
      headings: ['Reservation Confirmed'],
      alerts: [],
      textSnippet: 'Reservation Confirmed BK-900',
    }),
    getConsoleErrors: async () => [],
  };

  const recording = {
    schemaVersion: '1.0.0',
    title: 'Hotel booking',
    environment: { initialUrl: 'https://demo.test/#/home', submitForms: true },
    steps: [
      {
        index: 0,
        toolName: 'search_hotels',
        toolType: 'javascript',
        args: { city: 'Paris', checkIn: '{{fn:daysFromToday:10}}' },
      },
      {
        index: 1,
        toolName: 'confirm_booking',
        toolType: 'declarative',
        submitForm: true,
        args: { hotelId: '{{steps.0.result.hotels.0.id}}', email: '{{fn:uniqueEmail:qa}}' },
      },
    ],
    assertions: [
      { type: 'allStepsSucceeded' },
      { type: 'lastResultFieldTruthy', path: 'bookingId' },
      { type: 'urlIncludes', value: '#/confirmed' },
      { type: 'domTextIncludes', value: 'Reservation Confirmed', caseInsensitive: true },
      { type: 'zeroConsoleErrors' },
    ],
  };

  const res = await DRN.runDeterministicRecording({
    recording,
    bridge,
    options: { sleep: instantSleep, now: '2026-12-07T00:00:00Z', stamp: '123', pollMs: 1 },
  });

  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.assertionsPassed, true);
  assert.strictEqual(executed.length, 2);
  assert.strictEqual(executed[0].args.checkIn, '2026-12-17');
  assert.strictEqual(executed[1].args.hotelId, 'HTL-777');
  assert.strictEqual(executed[1].args.email, 'qa+123@example.test');
  assert.strictEqual(executed[1].submitForms, true);
});

test('fails cleanly when a tool returns an error or page emits console errors', async () => {
  const bridge = {
    listTools: async () => [{ name: 'create_contact' }],
    executeTool: async () => ({ result: { ok: true }, error: null }),
    getDomSummary: async () => ({ url: 'https://demo.test/', headings: [], alerts: [], textSnippet: '' }),
    getConsoleErrors: async () => [{ level: 'error', text: 'Uncaught ReferenceError: x is not defined' }],
  };

  const res = await DRN.runDeterministicRecording({
    recording: {
      schemaVersion: '1.0.0',
      environment: { initialUrl: '' },
      steps: [{ index: 0, toolName: 'create_contact', toolType: 'javascript', args: {} }],
      assertions: [{ type: 'allStepsSucceeded' }, { type: 'zeroConsoleErrors' }],
    },
    bridge,
    options: { sleep: instantSleep },
  });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.assertionsPassed, false);
  const consoleCheck = res.assertionResults.find((a) => a.assertion.type === 'zeroConsoleErrors');
  assert.strictEqual(consoleCheck.ok, false);
});

test('reports clear timeout error listing available tools when expected tool never mounts', async () => {
  const bridge = {
    listTools: async () => [{ name: 'other_tool' }],
    executeTool: async () => { throw new Error('should not execute'); },
    getDomSummary: async () => null,
    getConsoleErrors: async () => [],
  };

  const res = await DRN.runDeterministicRecording({
    recording: {
      schemaVersion: '1.0.0',
      environment: {},
      steps: [{ index: 0, toolName: 'missing_tool', toolType: 'javascript', args: {} }],
      assertions: [{ type: 'allStepsSucceeded' }],
    },
    bridge,
    options: { sleep: instantSleep, timeoutMs: 0, toolTimeoutMs: 0 },
  });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.toolCalls.length, 1);
  assert.match(res.toolCalls[0].output, /Timed out.*missing_tool.*other_tool/);
});

test('unwraps standard MCP { content: [{ type: "text", text }] } envelopes for step correlations', async () => {
  const executed = [];
  const bridge = {
    listTools: async () => [{ name: 'get_results' }, { name: 'view_hotel' }],
    executeTool: async ({ name, args }) => {
      executed.push({ name, args });
      if (name === 'get_results') {
        return {
          result: { content: [{ type: 'text', text: JSON.stringify({ hotels: [{ id: 'champs' }] }) }] },
          error: null,
        };
      }
      return { result: { content: [{ type: 'text', text: '{"ok":true}' }] }, error: null };
    },
    getDomSummary: async () => ({ url: 'https://demo.test/#/hotel/champs', headings: [], alerts: [], textSnippet: '' }),
    getConsoleErrors: async () => [],
  };

  const res = await DRN.runDeterministicRecording({
    recording: {
      schemaVersion: '1.0.0',
      environment: {},
      steps: [
        { index: 0, toolName: 'get_results', toolType: 'javascript', args: {} },
        { index: 1, toolName: 'view_hotel', toolType: 'javascript', args: { id: '{{steps.0.result.hotels.0.id}}' } },
      ],
      assertions: [{ type: 'allStepsSucceeded' }, { type: 'zeroConsoleErrors' }],
    },
    bridge,
    options: { sleep: instantSleep },
  });

  assert.strictEqual(res.ok, true);
  assert.strictEqual(executed[1].args.id, 'champs');
});

test('preserves explicit MCP isError=true and isError=false in deterministic runner', async () => {
  const errBridge = {
    listTools: async () => [{ name: 'save_employee' }],
    executeTool: async () => ({
      result: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ reason: 'Duplicate reference' }) }],
      },
      error: null,
    }),
    getDomSummary: async () => null,
    getConsoleErrors: async () => [],
  };

  const failedRun = await DRN.runDeterministicRecording({
    recording: {
      schemaVersion: '1.0.0',
      environment: {},
      steps: [{ index: 0, toolName: 'save_employee', toolType: 'javascript', args: {} }],
      assertions: [{ type: 'allStepsSucceeded' }, { type: 'zeroConsoleErrors' }],
    },
    bridge: errBridge,
    options: { sleep: instantSleep },
  });
  assert.strictEqual(failedRun.ok, false);
  assert.strictEqual(failedRun.toolCalls[0].ok, false);
  assert.strictEqual(failedRun.toolCalls[0].isError, true);

  const okBridge = {
    listTools: async () => [{ name: 'check_summary' }],
    executeTool: async () => ({
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ note: 'No ERROR detected in payrun' }) }],
      },
      error: null,
    }),
    getDomSummary: async () => null,
    getConsoleErrors: async () => [],
  };

  const okRun = await DRN.runDeterministicRecording({
    recording: {
      schemaVersion: '1.0.0',
      environment: {},
      steps: [{ index: 0, toolName: 'check_summary', toolType: 'javascript', args: {} }],
      assertions: [{ type: 'allStepsSucceeded' }, { type: 'zeroConsoleErrors' }],
    },
    bridge: okBridge,
    options: { sleep: instantSleep },
  });
  assert.strictEqual(okRun.ok, true);
  assert.strictEqual(okRun.toolCalls[0].isError, false);
});

test('computeSchemaDiff distinguishes unchanged contract from schema changes and populates contractDiagnostic on replay failure', async () => {
  const recordedSchema = {
    type: 'object',
    properties: {
      city: { type: 'string' },
      province: { type: 'string', enum: ['ON', 'QC'] },
    },
    required: ['city', 'province'],
  };
  const sameDiff = DRN.computeSchemaDiff(recordedSchema, recordedSchema);
  assert.strictEqual(sameDiff.changed, false);
  assert.match(sameDiff.summary, /unchanged/i);

  const evolvedSchema = {
    type: 'object',
    properties: {
      city: { type: 'string' },
      region: { type: 'string', enum: ['ON', 'BC'] },
    },
    required: ['city', 'region'],
  };
  const changedDiff = DRN.computeSchemaDiff(recordedSchema, evolvedSchema);
  assert.strictEqual(changedDiff.changed, true);
  assert.deepStrictEqual(changedDiff.addedProperties, ['region']);
  assert.deepStrictEqual(changedDiff.removedProperties, ['province']);
  assert.deepStrictEqual(changedDiff.addedRequired, ['region']);
  assert.deepStrictEqual(changedDiff.removedRequired, ['province']);
  assert.match(changedDiff.summary, /removed props: province/);

  // Simulate a replay failure where the live tool's inputSchema drifted
  const bridge = {
    listTools: async () => [{ name: 'save_company', inputSchema: evolvedSchema }],
    executeTool: async () => ({
      result: { isError: true, content: [{ type: 'text', text: 'Missing required field: region' }] },
      error: null,
    }),
    getDomSummary: async () => null,
    getConsoleErrors: async () => [],
  };
  const run = await DRN.runDeterministicRecording({
    recording: {
      schemaVersion: '1.0.0',
      environment: {},
      steps: [{ index: 0, toolName: 'save_company', toolType: 'javascript', args: { city: 'Ottawa', province: 'ON' }, inputSchema: recordedSchema }],
      assertions: [{ type: 'allStepsSucceeded' }],
    },
    bridge,
    options: { sleep: instantSleep },
  });

  assert.strictEqual(run.ok, false);
  assert.ok(run.contractDiagnostic);
  assert.strictEqual(run.contractDiagnostic.failureKind, 'tool_error');
  assert.strictEqual(run.contractDiagnostic.toolPresent, true);
  assert.strictEqual(run.contractDiagnostic.schemaDiff.changed, true);
  assert.deepStrictEqual(run.contractDiagnostic.schemaDiff.addedRequired, ['region']);
});
