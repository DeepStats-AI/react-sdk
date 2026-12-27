// Imports the built package the way Node consumers will, to catch broken ESM output.
const sdk = await import('../dist/index.js');
const expected = ['DeepStatsClient', 'DeepStatsProvider', 'useExperiment', 'useLogEvent', 'getOrCreateDeviceId'];
const missing = expected.filter((name) => !(name in sdk));
if (missing.length) {
  console.error(`dist/index.js is missing exports: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`ESM import OK (${Object.keys(sdk).length} exports)`);
