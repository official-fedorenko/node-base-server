// Общая подготовка входных файлов (start.js, setup.js): подавление ExperimentalWarning.
// Файл ничего не импортирует: node:sqlite выдаёт предупреждение при загрузке, подмена должна быть раньше.

/**
 * Пропускает только ExperimentalWarning, остальные предупреждения идут как обычно.
 * Тип приходит строкой вторым аргументом, в options.type или в warning.name.
 */
export function suppressExperimentalWarning() {
  const original = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...args) {
    const type = typeof args[0] === 'string' ? args[0] : args[0]?.type;
    if (type === 'ExperimentalWarning' || warning?.name === 'ExperimentalWarning') return;
    return original.call(process, warning, ...args);
  };
}
