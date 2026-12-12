// Setup wizard and commands: node setup.js [command] [flags]. Help: node setup.js --help
// No static imports, like start.js: first the Node version check and ExperimentalWarning suppression.

const MIN_MAJOR = 24;

const major = Number(process.versions.node.split('.')[0]);
if (major < MIN_MAJOR) {
  console.error(`Node ${MIN_MAJOR} or newer is required, current version is ${process.versions.node}.`);
  process.exit(1);
}

const { suppressExperimentalWarning } = await import('./core/preflight.js');
suppressExperimentalWarning();

const { main } = await import('./core/setup/index.js');
process.exitCode = await main(process.argv.slice(2));
