// Small shared filesystem and logging helpers (used by the module loader and the setup commands).
import { rm, stat } from 'node:fs/promises';

/** Whether the path exists; any error other than "not found" is thrown. */
export async function exists(p) {
  try { await stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** Recursive removal that tolerates a missing path and retries on transient errors (Windows: a scanner holds a file). */
export const removeTree = (p) => rm(p, { recursive: true, force: true, maxRetries: 3 });

/** A logger for command-line work: debug is silent, everything else goes to out(). */
export const outLog = (out) => ({ debug() {}, info: out, warn: out, error: out });
