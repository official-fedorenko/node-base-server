// Shared preparation for the entry files (start.js, setup.js): suppressing ExperimentalWarning.
// The file imports nothing: node:sqlite emits the warning on load, so the override must come earlier.

/**
 * Suppresses only ExperimentalWarning; other warnings pass as usual.
 * The type arrives as a string in the second argument, in options.type or in warning.name.
 */
export function suppressExperimentalWarning() {
  const original = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...args) {
    const type = typeof args[0] === 'string' ? args[0] : args[0]?.type;
    if (type === 'ExperimentalWarning' || warning?.name === 'ExperimentalWarning') return;
    return original.call(process, warning, ...args);
  };
}
