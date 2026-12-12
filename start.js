// Entry file: no static imports, so that the Node version check
// and the ExperimentalWarning suppression run before the main code (node:sqlite) is loaded.

const MIN_MAJOR = 24;

const major = Number(process.versions.node.split('.')[0]);
if (major < MIN_MAJOR) {
  console.error(`Node ${MIN_MAJOR} or newer is required, current version is ${process.versions.node}.`);
  process.exit(1);
}

const { suppressExperimentalWarning } = await import('./core/preflight.js');
suppressExperimentalWarning();

await import('./server.js');
