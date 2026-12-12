// Running tests: node test/run.js [filter by file name]
// run() with execArgv silences ExperimentalWarning in child processes (the emitWarning override in start.js does not apply to them).
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const filter = process.argv[2] ?? '';
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.test.js') && f.includes(filter))
  .map((f) => join(dir, f));

if (!files.length) {
  console.error('No test files found');
  process.exit(1);
}

let failed = false;
const stream = run({ files, execArgv: ['--disable-warning=ExperimentalWarning'] });
stream.on('test:fail', () => { failed = true; });
stream.compose(spec).pipe(process.stdout);
stream.on('end', () => { process.exitCode = failed ? 1 : 0; });
