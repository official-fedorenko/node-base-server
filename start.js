// Входной файл: без статических импортов, чтобы проверка версии Node
// и подавление ExperimentalWarning сработали до загрузки основного кода (node:sqlite).

const MIN_MAJOR = 24;

const major = Number(process.versions.node.split('.')[0]);
if (major < MIN_MAJOR) {
  console.error(`Нужен Node ${MIN_MAJOR} или новее, сейчас ${process.versions.node}.`);
  process.exit(1);
}

const { suppressExperimentalWarning } = await import('./core/preflight.js');
suppressExperimentalWarning();

await import('./server.js');
