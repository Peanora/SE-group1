// The CLI reports a file with zero cases as one passing test. Only a successful
// per-file node:test summary can establish that a real case finished.
const path = require('node:path');
const { run } = require('node:test');
const { tap } = require('node:test/reporters');

const entry = path.resolve(process.argv[2]);
const results = run({ files: [entry] });
let passed = false;
results.on('test:summary', ({ file, success, counts }) => {
  if (file && !path.relative(entry, file) && success && counts.passed > 0) passed = true;
  if (!file && !success) process.exitCode = 1;
});
results.on('end', () => {
  if (!passed && !process.exitCode) {
    console.error('没有通过的测试用例。');
    process.exitCode = 1;
  }
});
results.compose(tap).pipe(process.stdout);
