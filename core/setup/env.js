// Правка текста .env: заполняет значения, не затирая то, что пользователь уже задал.
import { parseEnv } from '../../config.js';

const KEY_RE = /^[A-Z][A-Z0-9_]*$/;

/** Значение в виде, который parseEnv прочитает обратно без искажений. */
export function formatValue(value) {
  const v = String(value);
  if (/[\r\n\0]/.test(v)) throw new Error('Значение .env не может содержать переводы строк');
  if (!/[\s#"']/.test(v)) return v;
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  throw new Error('Значение .env не может содержать одновременно " и \'');
}

/**
 * Задаёт KEY=value. Если ключ уже есть с непустым значением, текст не меняется
 * (кроме force: так заменяются значения-образцы из .env.example в новом файле).
 * Пустое значение (KEY=) заполняется на месте, отсутствующий ключ дописывается в конец.
 * Комментарии, порядок строк и вид перевода строки (LF или CRLF) сохраняются.
 */
export function setEnvValue(text, key, value, { force = false } = {}) {
  if (!KEY_RE.test(key)) throw new Error(`Недопустимое имя ключа .env: «${key}»`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const i = lines.findLastIndex((line) => re.test(line)); // при дублях действует последняя строка, как в parseEnv
  if (i >= 0) {
    if (!force && parseEnv(lines[i])[key]) return text;
    lines[i] = `${key}=${formatValue(value)}`;
    return lines.join(eol);
  }
  const base = text === '' || text.endsWith('\n') ? text : text + eol;
  return `${base}${key}=${formatValue(value)}${eol}`;
}
