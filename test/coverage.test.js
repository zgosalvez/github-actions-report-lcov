const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { getTotalCoverage } = require('../src/coverage');

test('gets line coverage with lcov-total', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcov-total-'));
  const coverageFile = path.join(tmpDir, 'lcov.info');

  fs.writeFileSync(coverageFile, [
    'SF:test.js',
    'DA:1,1',
    'DA:2,0',
    'LF:2',
    'LH:1',
    'end_of_record',
  ].join('\n'));

  try {
    assert.equal(await getTotalCoverage(coverageFile), 50);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('returns 100% when every line is hit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcov-total-'));
  const coverageFile = path.join(tmpDir, 'lcov.info');

  fs.writeFileSync(coverageFile, [
    'SF:test.js',
    'DA:1,1',
    'DA:2,2',
    'LF:2',
    'LH:2',
    'end_of_record',
  ].join('\n'));

  try {
    assert.equal(await getTotalCoverage(coverageFile), 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
