// Мастер установки и команды: node setup.js [команда] [флаги]. Справка: node setup.js --help
// Без статических импортов, как start.js: сначала проверка версии Node и подавление ExperimentalWarning.

const MIN_MAJOR = 24;

const major = Number(process.versions.node.split('.')[0]);
if (major < MIN_MAJOR) {
  console.error(`Нужен Node ${MIN_MAJOR} или новее, сейчас ${process.versions.node}.`);
  process.exit(1);
}

const { suppressExperimentalWarning } = await import('./core/preflight.js');
suppressExperimentalWarning();

const { main } = await import('./core/setup/index.js');
process.exitCode = await main(process.argv.slice(2));
