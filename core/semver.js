// Минимальный разбор версий: подмножество semver, которого хватает ядру и модулям.
// Версия: только X.Y.Z (без пререлизов и build-метаданных).
// Диапазон: версии через пробел (пробел значит «и»); операторы ^, >=, >, <=, <, точная версия.
// Нет: ||, ~, *, x-диапазонов, оператора = и пробела между оператором и версией.
// Диапазоны npm здесь не разбираем: они передаются в npm как есть.

export class SemverError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SemverError';
  }
}

const NUM = '(0|[1-9]\\d{0,8})'; // без ведущих нулей, до 9 цифр
const VERSION_RE = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}$`);
const TOKEN_RE = new RegExp(`^(\\^|>=|<=|>|<)?(${NUM}\\.${NUM}\\.${NUM})$`);
const MAX_RANGE_LENGTH = 100;

/** '1.2.3' -> [1, 2, 3]. Бросает SemverError. */
export function parseVersion(text) {
  const m = typeof text === 'string' ? VERSION_RE.exec(text) : null;
  if (!m) throw new SemverError(`Некорректная версия «${String(text).slice(0, 50)}»: нужен формат X.Y.Z`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** -1, 0 или 1. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

const str = (v) => v.join('.');

/** Диапазон -> список сравнений [{op, version: [x, y, z]}], все должны выполняться. */
function parseRange(range) {
  if (typeof range !== 'string' || !range.trim() || range.length > MAX_RANGE_LENGTH) {
    throw new SemverError('Диапазон версий должен быть непустой строкой до 100 символов');
  }
  const comparators = [];
  for (const token of range.trim().split(/\s+/)) {
    const m = TOKEN_RE.exec(token);
    if (!m) throw new SemverError(`Не поддерживается «${token.slice(0, 50)}» в диапазоне «${range.slice(0, 50)}»`);
    const version = parseVersion(m[2]);
    if (m[1] === '^') {
      // ^1.2.3 = >=1.2.3 <2.0.0; ^0.2.3 = >=0.2.3 <0.3.0; ^0.0.3 = >=0.0.3 <0.0.4
      const upper = version[0] > 0 ? [version[0] + 1, 0, 0] : version[1] > 0 ? [0, version[1] + 1, 0] : [0, 0, version[2] + 1];
      comparators.push({ op: '>=', version }, { op: '<', version: upper });
    } else {
      comparators.push({ op: m[1] ?? '=', version });
    }
  }
  return comparators;
}

/** Проверяет диапазон. Бросает SemverError, иначе возвращает true. */
export function validateRange(range) {
  parseRange(range);
  return true;
}

/** Подходит ли версия под диапазон. */
export function satisfies(version, range) {
  const v = str(parseVersion(version));
  return parseRange(range).every(({ op, version: want }) => {
    const c = compareVersions(v, str(want));
    return { '=': c === 0, '>': c > 0, '>=': c >= 0, '<': c < 0, '<=': c <= 0 }[op];
  });
}

/**
 * Самый свежий тег из списка имён тегов. Принимаются «1.2.3» и «v1.2.3»; прочие теги
 * (в том числе пререлизы 1.2.3-beta) игнорируются. Возвращает исходное имя тега или undefined.
 */
export function latestTag(tags) {
  let best;
  let bestVersion;
  for (const tag of tags) {
    const version = typeof tag === 'string' ? tag.replace(/^v/, '') : '';
    if (!VERSION_RE.test(version)) continue;
    if (bestVersion === undefined || compareVersions(version, bestVersion) > 0) {
      best = tag;
      bestVersion = version;
    }
  }
  return best;
}
