'use strict';

const test = require('node:test');
const assert = require('node:assert');
const PWG = require('../lib/playwright-generator.js');

test('generates a clean, zero-waitForTimeout Playwright spec with correlated variables and helpers', () => {
  const spec = PWG.generatePlaywrightSpec({
    schemaVersion: '1.0.0',
    recordedAt: '2026-12-07T16:00:00Z',
    title: 'Hotel Chain: Book Le Champs-Élysées',
    testCase: {
      expectedResult: 'Shows Reservation Confirmed with bookingId',
    },
    environment: {
      initialUrl: 'https://demo.test/#/home',
      submitForms: true,
    },
    steps: [
      {
        index: 0,
        toolName: 'search_hotels',
        toolType: 'javascript',
        args: {
          city: 'Paris',
          checkIn: '{{fn:daysFromToday:14}}',
          guests: 2,
        },
        urlBefore: 'https://demo.test/#/home',
        urlAfter: 'https://demo.test/#/search',
      },
      {
        index: 1,
        toolName: 'complete_booking',
        toolType: 'declarative',
        submitForm: true,
        args: {
          hotelId: '{{steps.0.result.hotels.0.id}}',
          email: '{{fn:uniqueEmail:carlos}}',
          apiKey: '{{env:TEST_API_KEY}}',
        },
        urlBefore: 'https://demo.test/#/book',
        urlAfter: 'https://demo.test/#/confirmed',
      },
    ],
    assertions: [
      { type: 'allStepsSucceeded' },
      { type: 'lastResultFieldTruthy', path: 'bookingId' },
      { type: 'urlIncludes', value: '#/confirmed' },
      { type: 'domTextIncludes', value: 'Reservation Confirmed', caseInsensitive: true },
      { type: 'zeroConsoleErrors' },
      { type: 'expectedResultNote', text: 'Shows Reservation Confirmed with bookingId' },
    ],
  });

  assert.ok(spec.includes("import { test, expect } from '@playwright/test';"));
  assert.ok(spec.includes("import { createWebMcpHarness } from './helpers/webmcp-harness';"));
  assert.ok(spec.includes('function daysFromToday('));
  assert.ok(spec.includes('function uniqueEmail('));
  assert.ok(!spec.includes('waitForTimeout'), 'must never emit fixed sleeps');
  assert.ok(spec.includes("await mcp.waitForTool('search_hotels');"));
  assert.ok(spec.includes('checkIn: daysFromToday(14)'));
  assert.ok(spec.includes('const step0Data: any = step0Res.data;'));
  assert.ok(spec.includes('hotelId: step0Data?.hotels?.[0]?.id'));
  assert.ok(spec.includes("email: uniqueEmail('carlos')"));
  assert.ok(spec.includes("apiKey: process.env.TEST_API_KEY ?? ''"));
  assert.ok(spec.includes('{ submitForms: true }'));
  assert.ok(spec.includes('expect(step1Data?.bookingId).toBeTruthy();'));
  assert.ok(spec.includes('toHaveURL(/#\\/search/)'), 'forward slashes in URL regex literals must be escaped');
  assert.ok(spec.includes('toHaveURL(/#\\/confirmed/)'));
  assert.ok(spec.includes("expect(consoleErrors, 'Page must emit zero console errors').toEqual([]);"));
});

test('omits unused helper functions when recording has no dynamic dates or emails', () => {
  const spec = PWG.generatePlaywrightSpec({
    schemaVersion: '1.0.0',
    title: 'Simple todo add',
    environment: { initialUrl: 'http://localhost:8080/demo/webmcp-demo.html' },
    steps: [
      { index: 0, toolName: 'add_todo', toolType: 'javascript', args: { text: 'Buy bread' } },
    ],
    assertions: [{ type: 'allStepsSucceeded' }, { type: 'zeroConsoleErrors' }],
  });

  assert.ok(!spec.includes('function daysFromToday'));
  assert.ok(!spec.includes('function uniqueEmail'));
  assert.ok(spec.includes("await mcp.callTool('add_todo',"));
});
