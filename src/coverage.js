async function getTotalCoverage(coverageFile) {
  const { default: lcovTotal } = await import('lcov-total/src/index.js');
  return lcovTotal(coverageFile);
}

module.exports = { getTotalCoverage };
