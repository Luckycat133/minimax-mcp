'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, describe } = require('node:test');

const BUILD_MCPB_PATH = path.resolve(__dirname, '../scripts/build-mcpb.js');

function loadNormalizePackResult() {
  const source = fs.readFileSync(BUILD_MCPB_PATH, 'utf8');
  const match = source.match(/function normalizePackResult\(rawPack\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'normalizePackResult should exist in scripts/build-mcpb.js');
  const fn = new Function(`${match[0]}; return normalizePackResult;`);
  return fn();
}

describe('build-mcpb normalizePackResult regression', () => {
  const normalizePackResult = loadNormalizePackResult();

  test('handles npm 10/11 array output', () => {
    const sample = [{ id: 'minimax-mcp@0.3.5', files: [{ path: 'package.json' }] }];
    assert.deepEqual(normalizePackResult(sample), sample[0]);
    assert.equal(normalizePackResult([]), null);
  });

  test('handles object with files array directly', () => {
    const sample = { files: [{ path: 'mcp-server.js' }] };
    assert.deepEqual(normalizePackResult(sample), sample);
  });

  test('handles single-entry map keyed by package spec', () => {
    const inner = { files: [{ path: 'README.md' }] };
    assert.deepEqual(normalizePackResult({ 'minimax-mcp@0.3.5': inner }), inner);
  });

  test('rejects invalid or multi-entry payloads', () => {
    assert.equal(normalizePackResult(null), null);
    assert.equal(normalizePackResult('string'), null);
    assert.equal(normalizePackResult(42), null);
    assert.equal(normalizePackResult({ a: {}, b: {} }), null);
  });
});
