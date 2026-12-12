// Входной файл: без статических импортов, чтобы проверка версии Node
// и подавление ExperimentalWarning сработали до загрузки основного кода (node:sqlite).

const MIN_MAJOR = 24;

const major = Number(process.versions.node.split('.')[0]);
if (major < MIN_MAJOR) {
  console.error(`Нужен Node ${MIN_MAJOR} или новее, сейчас ${process.versions.node}.`);
  process.exit(1);
}

// Пропускаем только ExperimentalWarning, остальные предупреждения идут как обычно.
// Тип приходит строкой вторым аргументом, в options.type или в warning.name.
const originalEmitWarning = process.emitWarning;
process.emitWarning = function emitWarning(warning, ...args) {
  const type = typeof args[0] === 'string' ? args[0] : args[0]?.type;
  if (type === 'ExperimentalWarning' || warning?.name === 'ExperimentalWarning') return;
  return originalEmitWarning.call(process, warning, ...args);
};

await import('./server.js');
