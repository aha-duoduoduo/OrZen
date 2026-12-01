import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseIdentity } from '../src/identity.ts';

test('the identity file: comments are dropped and $(NAME) takes an earlier value', () => {
  const values = parseIdentity('// a comment\nORZEN_BUNDLE_ID = com.example.OrZen // after\nORZEN_APP_FOLDER = $(ORZEN_BUNDLE_ID).dev\n');
  assert.deepEqual(values, { ORZEN_BUNDLE_ID: 'com.example.OrZen', ORZEN_APP_FOLDER: 'com.example.OrZen.dev' });
});
