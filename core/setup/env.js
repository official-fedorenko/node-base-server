// Editing .env text: fills in values without overwriting what the user has already set.
import { parseEnv } from '../../config.js';

const KEY_RE = /^[A-Z][A-Z0-9_]*$/;

/** The value in a form that parseEnv reads back without distortion. */
export function formatValue(value) {
  const v = String(value);
  if (/[\r\n\0]/.test(v)) throw new Error('An .env value cannot contain line breaks');
  if (!/[\s#"']/.test(v)) return v;
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  throw new Error('An .env value cannot contain both " and \'');
}

/**
 * Sets KEY=value. If the key already exists with a non-empty value, the text is unchanged
 * (except with force: this is how sample values from .env.example are replaced in a new file).
 * An empty value (KEY=) is filled in place, a missing key is appended to the end.
 * Comments, line order and the line ending style (LF or CRLF) are preserved.
 */
export function setEnvValue(text, key, value, { force = false } = {}) {
  if (!KEY_RE.test(key)) throw new Error(`Invalid .env key name: "${key}"`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const i = lines.findLastIndex((line) => re.test(line)); // with duplicates the last line wins, as in parseEnv
  if (i >= 0) {
    if (!force && parseEnv(lines[i])[key]) return text;
    lines[i] = `${key}=${formatValue(value)}`;
    return lines.join(eol);
  }
  const base = text === '' || text.endsWith('\n') ? text : text + eol;
  return `${base}${key}=${formatValue(value)}${eol}`;
}
