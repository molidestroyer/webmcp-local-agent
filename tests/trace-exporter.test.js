'use strict';

const test = require('node:test');
const assert = require('node:assert');
const TE = require('../lib/trace-exporter.js');
const TR = require('../lib/template-resolver.js');

test('prunes wait, cancelled calls and recovered failures while keeping happy path', () => {
  const { pruned, droppedCount } = TE.pruneToolCalls([
    { name: 'search_hotels', ok: false, output: 'Error: missing city', args: {} },
    { name: 'wait', ok: true, output: 'Waited 5s', args: { seconds: 5 } },
    { name: 'search_hotels', ok: true, output: '{"hotels":[{"id":"HTL-9821"}]}', args: { city: 'Barcelona' } },
    { name: 'book', ok: false, note: 'CANCELLED', output: 'User cancelled', args: {} },
    { name: 'select_hotel', ok: true, output: '{"ok":true}', args: { hotelId: 'HTL-9821' } },
  ]);

  assert.strictEqual(droppedCount, 3);
  assert.deepStrictEqual(pruned.map((c) => c.name), ['search_hotels', 'select_hotel']);
});

test('compiles AI turn into RecordedWebMCPExecution with correlations, dynamic dates/emails, secret redaction and assertions', () => {
  const rec = TE.compileExecutionToRecording({
    turn: {
      n: 1,
      mode: 'ai',
      initialUrl: 'https://demo.test/#/home',
      tabUrl: 'https://demo.test/#/confirmed',
      verdict: 'ok "Done"',
      submitForms: true,
      toolCalls: [
        {
          name: 'search_hotels',
          ok: true,
          ms: 140,
          args: { city: 'Barcelona', checkIn: '2026-12-21', checkOut: '2026-12-24', guests: 2 },
          output: JSON.stringify({ hotels: [{ id: 'HTL-9821', name: 'Atelier' }] }),
          meta: { toolType: 'javascript', urlBefore: 'https://demo.test/#/home', urlAfter: 'https://demo.test/#/search' },
        },
        {
          name: 'wait',
          ok: true,
          ms: 5000,
          args: { seconds: 5 },
          output: 'Waited 5 seconds',
        },
        {
          name: 'confirm_booking',
          ok: true,
          ms: 420,
          args: {
            hotelId: 'HTL-9821',
            guestEmail: 'carlos.mendoza@example.com',
            password: 'super-secret-password',
          },
          output: JSON.stringify({ submitted: true, bookingId: 'BK-2026-77' }),
          meta: { toolType: 'declarative', submitForm: true, urlBefore: 'https://demo.test/#/book', urlAfter: 'https://demo.test/#/confirmed' },
        },
      ],
      errors: [],
    },
    testCase: {
      suiteId: 'hotel-suite',
      id: 'TC-01',
      title: 'Complete hotel booking',
      prompt: 'Book a hotel in Barcelona',
      expectedResult: 'Confirmation shows bookingId',
    },
    domSummary: {
      url: 'https://demo.test/#/confirmed',
      title: 'Reservation Confirmed',
      headings: ['Reservation Confirmed'],
      alerts: [],
      textSnippet: 'Reservation Confirmed BK-2026-77',
    },
    options: { recordedAt: '2026-12-07T12:00:00Z' },
  });

  assert.strictEqual(rec.schemaVersion, '1.0.0');
  assert.strictEqual(rec.rawStepsCount, 3);
  assert.strictEqual(rec.prunedCount, 1);
  assert.strictEqual(rec.steps.length, 2);

  // Step 0: dates parameterized relative to recordedAt (2026-12-07)
  assert.strictEqual(rec.steps[0].args.checkIn, '{{fn:daysFromToday:14}}');
  assert.strictEqual(rec.steps[0].args.checkOut, '{{fn:daysFromToday:17}}');

  // Step 1: hotelId correlated from step 0 result, email parameterized, password redacted
  assert.strictEqual(rec.steps[1].args.hotelId, '{{steps.0.result.hotels.0.id}}');
  assert.strictEqual(rec.steps[1].args.guestEmail, '{{fn:uniqueEmail:carlos.mendoza}}');
  assert.strictEqual(rec.steps[1].args.password, '{{env:TEST_PASSWORD}}');
  assert.strictEqual(rec.steps[1].toolType, 'declarative');
  assert.strictEqual(rec.steps[1].submitForm, true);
  assert.strictEqual(rec.steps[1].correlations.length, 1);
  assert.strictEqual(rec.steps[1].correlations[0].fromStepIndex, 0);

  // Derived assertions include result field, url, dom heading, zero console errors, expectedResultNote
  const types = rec.assertions.map((a) => a.type);
  assert.ok(types.includes('allStepsSucceeded'));
  assert.ok(types.includes('lastResultFieldTruthy'));
  assert.ok(types.includes('urlIncludes'));
  assert.ok(types.includes('domTextIncludes'));
  assert.ok(types.includes('zeroConsoleErrors'));
  assert.ok(types.includes('expectedResultNote'));

  // Round-trip verification with TemplateResolver
  const resolvedStep1 = TR.resolveArgs(rec.steps[1].args, {
    stepResults: [{ hotels: [{ id: 'HTL-NEW-999' }] }],
    stamp: '42',
    env: { TEST_PASSWORD: 'ci-password' },
  });
  assert.strictEqual(resolvedStep1.hotelId, 'HTL-NEW-999');
  assert.strictEqual(resolvedStep1.guestEmail, 'carlos.mendoza+42@example.test');
  assert.strictEqual(resolvedStep1.password, 'ci-password');
});
