'use strict';

const test = require('node:test');
const assert = require('node:assert');
const TR = require('../lib/template-resolver.js');

test('resolves nested step correlations preserving primitive and object types without eval', () => {
  const args = TR.resolveArgs(
    {
      hotelId: '{{steps.0.result.hotels.0.id}}',
      price: '{{steps.0.result.hotels[0].price}}',
      label: 'Booking {{steps.0.result.hotels.0.name}} (#{{steps.0.result.hotels.0.id}})',
      nested: { ids: ['{{steps.0.result.hotels.0.id}}', '{{steps.0.result.hotels.1.id}}'] },
    },
    {
      stepResults: [
        {
          hotels: [
            { id: 'HTL-9821', name: 'Champs', price: 420 },
            { id: 'HTL-1111', name: 'Montmartre', price: 310 },
          ],
        },
      ],
    }
  );

  assert.strictEqual(args.hotelId, 'HTL-9821');
  assert.strictEqual(args.price, 420);
  assert.strictEqual(args.label, 'Booking Champs (#HTL-9821)');
  assert.deepStrictEqual(args.nested.ids, ['HTL-9821', 'HTL-1111']);
});

test('throws CorrelationResolutionError when step or nested path is missing (never passes "undefined")', () => {
  assert.throws(
    () => TR.resolveArgs({ id: '{{steps.0.result.missing.key}}' }, { stepResults: [{ ok: true }] }),
    (err) => err instanceof TR.CorrelationResolutionError && err.code === 'CORRELATION_MISSING'
  );
  assert.throws(
    () => TR.resolveArgs({ id: '{{steps.3.result.id}}' }, { stepResults: [{ id: 'a' }] }),
    (err) => err instanceof TR.CorrelationResolutionError && err.code === 'STEP_NOT_FOUND'
  );
});

test('resolves daysFromToday, uniqueEmail, uuid and env tokens deterministically', () => {
  const args = TR.resolveArgs(
    {
      checkIn: '{{fn:daysFromToday:14}}',
      checkOut: '{{fn:daysFromToday:17}}',
      email: '{{fn:uniqueEmail:qa-hotel}}',
      ref: '{{fn:uuid}}',
      apiKey: '{{env:TEST_API_KEY}}',
    },
    {
      now: '2026-12-07T10:00:00Z',
      stamp: '1700000000',
      uuid: () => '00000000-0000-4000-8000-000000000001',
      env: { TEST_API_KEY: 'sk-live-test' },
    }
  );

  assert.strictEqual(args.checkIn, '2026-12-21');
  assert.strictEqual(args.checkOut, '2026-12-24');
  assert.strictEqual(args.email, 'qa-hotel+1700000000@example.test');
  assert.strictEqual(args.ref, '00000000-0000-4000-8000-000000000001');
  assert.strictEqual(args.apiKey, 'sk-live-test');
});

test('rejects unsupported template expressions instead of evaluating code', () => {
  assert.throws(
    () => TR.resolveArgs({ x: '{{process.exit(1)}}' }, {}),
    (err) => err instanceof TR.CorrelationResolutionError && err.code === 'UNSUPPORTED_TOKEN'
  );
});
