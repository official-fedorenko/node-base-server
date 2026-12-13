// Minimal version parsing: a subset of semver that is enough for the core and modules.
// Version: only X.Y.Z (no prereleases or build metadata).
// Range: versions separated by spaces (a space means "and"); operators ^, >=, >, <=, <, exact version.
// Not supported: ||, ~, *, x-ranges, the = operator, and a space between operator and version.
// npm ranges are not parsed here: they are passed to npm as is.

export class SemverError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SemverError';
  }
}

const NUM = '(0|[1-9]\\d{0,8})'; // no leading zeros, up to 9 digits
const VERSION_RE = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}$`);
const TOKEN_RE = new RegExp(`^(\\^|>=|<=|>|<)?(${NUM}\\.${NUM}\\.${NUM})$`);
const MAX_RANGE_LENGTH = 100;

/**
 * The release part of a version ("0.2.0-beta.1+build" -> "0.2.0"): the core may be a prerelease build,
 * but ranges are compared against its release number. Throws SemverError if what remains is not X.Y.Z.
 */
export function coreRelease(text) {
  const release = typeof text === 'string' ? text.replace(/[-+].*$/, '') : text;
  parseVersion(release);
  return release;
}

/** '1.2.3' -> [1, 2, 3]. Throws SemverError. */
export function parseVersion(text) {
  const m = typeof text === 'string' ? VERSION_RE.exec(text) : null;
  if (!m) throw new SemverError(`Invalid version "${String(text).slice(0, 50)}": expected format X.Y.Z`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** -1, 0 or 1. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

const str = (v) => v.join('.');

/** Range -> list of comparators [{op, version: [x, y, z]}], all of which must hold. */
function parseRange(range) {
  if (typeof range !== 'string' || !range.trim() || range.length > MAX_RANGE_LENGTH) {
    throw new SemverError('A version range must be a non-empty string of up to 100 characters');
  }
  const comparators = [];
  for (const token of range.trim().split(/\s+/)) {
    const m = TOKEN_RE.exec(token);
    if (!m) throw new SemverError(`Unsupported "${token.slice(0, 50)}" in range "${range.slice(0, 50)}"`);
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

/** Validates a range. Throws SemverError, otherwise returns true. */
export function validateRange(range) {
  parseRange(range);
  return true;
}

/** Whether the version fits the range. */
export function satisfies(version, range) {
  const v = str(parseVersion(version));
  return parseRange(range).every(({ op, version: want }) => {
    const c = compareVersions(v, str(want));
    return { '=': c === 0, '>': c > 0, '>=': c >= 0, '<': c < 0, '<=': c <= 0 }[op];
  });
}

/**
 * The newest tag from a list of tag names. "1.2.3" and "v1.2.3" are accepted; other tags
 * (including prereleases like 1.2.3-beta) are ignored. Returns the original tag name or undefined.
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
