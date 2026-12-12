// Серверный шаблонизатор без зависимостей и без eval: шаблон разбирается в дерево и исполняется функциями.
//
// Синтаксис:
//   {{name}}, {{user.name}}   вывод с экранированием (& < > " ')
//   {{{raw}}}                 сырой вывод (только доверенный HTML)
//   {{json data}}             JSON, безопасный для <script> (единственная подстановка внутри <script>)
//   {{#if x}}..{{else}}..{{/if}}, {{#unless x}}..{{/unless}}   условие по истинности (пустой массив ложен)
//   {{#each items}}..{{else}}..{{/each}}   цикл; внутри this, @index, @first, @last, @root
//   {{> partial}}             вставка views/partials/partial.html с текущим контекстом
//   {{layout 'name'}}         в начале страницы: страница вставляется в views/layouts/name.html
//   {{@content}}              в каркасе: содержимое страницы
//   {{head}}                  в <head> каркаса: title, description, canonical, hreflang (готовит вызывающий)
//   {{t 'key' name=user.name}} перевод
//   {{! комментарий }}
// Выражения не вычисляются. Имена ищутся только среди собственных свойств текущего контекста
// (без родительских контекстов и прототипов), на внешний контекст указывает @root.
//
// Защита зависит от места подстановки в HTML (его отслеживает разбор шаблона при компиляции):
//   - внутри <script>, <style> и атрибутов on*, srcdoc, srcset подстановки запрещены, кроме {{json}}
//     (в <script> и в атрибутах, не в <style>);
//   - значение атрибута должно быть в кавычках, подстановки в именах тегов и атрибутов запрещены;
//   - подстановка, занимающая весь атрибут href, src, action и т.п., проверяется по белому списку схем
//     (http, https, mailto, относительные); в таких атрибутах значение не может начинаться с подстановки
//     вместе с другим текстом (иначе схему не проверить);
//   - блоки {{#if}} и {{#each}} не должны менять HTML-контекст (одна ветка открывает тег, другая нет);
//   - шаблон и частичные шаблоны должны заканчиваться вне тега, атрибута, <script> и комментария.

export class TemplateError extends Error {
  constructor(message, { name, line } = {}) {
    super(`${name ?? 'Шаблон'}${line ? `:${line}` : ''}: ${message}`);
    this.name = 'TemplateError';
    this.template = name;
    this.line = line;
  }
}

const MAX_SOURCE = 1024 * 1024;
const MAX_DEPTH = 20; // вложенность частичных шаблонов
const MAX_NESTING = 50; // вложенность блоков
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const SEGMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+)$/;
const URL_SCHEMES = new Set(['http', 'https', 'mailto']);
// Атрибуты со ссылкой: подстановка на весь атрибут проверяется по схеме.
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'data', 'cite', 'background', 'ping', 'xlink:href', 'manifest']);
// Атрибуты, где любая подстановка небезопасна.
const FORBIDDEN_ATTRS = new Set(['srcdoc', 'srcset', 'imagesrcset', 'style']);
const BANNED_TEXT = /<!--?>|<!--->|--!>|<\s*(?:noscript|xmp|iframe|noembed|noframes|plaintext)\b/i;
const RAW_MODES = new Set(['script', 'style']);
const SAFE_URL_START = /^(?:\/|#|\?|\.\.?\/|https?:\/\/|mailto:)/i;

// ---------------------------------------------------------------------------------------------
// Экранирование
// ---------------------------------------------------------------------------------------------

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// U+2028 и U+2029 собираются из кодов: сырой символ в исходнике ломает регулярное выражение.
const JSON_UNSAFE = new RegExp('[<>&\'`$' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
/** JSON для вставки в <script> и атрибуты: < > & и разделители строк записываются \uXXXX. */
export function jsonForScript(value) {
  const json = JSON.stringify(value) ?? 'null';
  return json.replace(JSON_UNSAFE, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/**
 * Проверка ссылки по белому списку схем. Браузер выбрасывает табы и переводы строк внутри URL
 * и обрезает управляющие символы по краям, поэтому проверяем уже очищенную строку.
 * Допустимо: http, https, mailto и относительные ссылки. Иначе возвращается «#».
 */
export function sanitizeUrl(value) {
  const cleaned = String(value).replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(cleaned);
  if (m && !URL_SCHEMES.has(m[1].toLowerCase())) return '#';
  return String(value);
}

// ---------------------------------------------------------------------------------------------
// Отслеживание HTML-контекста при разборе шаблона
// ---------------------------------------------------------------------------------------------

const commonPrefix = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i += 1; return a.slice(0, i); };
const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isLetter = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

/** Небольшой конечный автомат HTML: знает, где мы (текст, тег, значение атрибута, script, style). */
class HtmlTracker {
  constructor() {
    this.s = { mode: 'data', tag: '', raw: '', attr: '', quote: '', prefix: '', frozen: false, buf: '' };
  }

  snapshot() { return { ...this.s }; }
  restore(snap) { this.s = { ...snap }; }
  key() { const { mode, tag, raw, attr, quote } = this.s; return `${mode}|${tag}|${raw}|${attr}|${quote}`; }
  /** После подстановки начало значения атрибута больше не известно. */
  bump() { this.s.frozen = true; }
  addPrefix(c) { if (!this.s.frozen && this.s.prefix.length < 64) this.s.prefix += c; }

  /** Где находится позиция: text, script, style, attr (quote непустая для значения в кавычках) или tag. */
  position() {
    const { mode, raw, attr, quote, prefix, frozen, tag } = this.s;
    if (mode === 'data' || mode === 'comment') return { kind: 'text' };
    if (mode === 'raw') return { kind: raw };
    if (mode === 'valueq' || mode === 'valueunq') return { kind: 'attr', attr, quote, prefix, frozen, tag };
    return { kind: 'tag' };
  }

  feed(text) {
    const s = this.s;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      switch (s.mode) {
        case 'data':
          if (c === '<') s.mode = 'lt';
          break;
        case 'lt':
          if (isLetter(c)) { s.mode = 'tagname'; s.buf = c; } else if (c === '/') s.mode = 'closelt';
          else if (c === '!') { s.mode = 'bang'; s.buf = ''; } else if (c === '?') s.mode = 'bogus';
          else { s.mode = 'data'; if (c === '<') s.mode = 'lt'; }
          break;
        case 'closelt':
          if (isLetter(c)) s.mode = 'closetag'; else { s.mode = 'data'; if (c === '<') s.mode = 'lt'; }
          break;
        case 'closetag':
        case 'bogus':
          if (c === '>') s.mode = 'data';
          break;
        case 'bang':
          s.buf += c;
          if (c === '>') s.mode = 'data';
          else if (s.buf === '--') { s.mode = 'comment'; s.buf = ''; } else if (s.buf.length >= 2) s.mode = 'bogus';
          break;
        case 'comment':
          if (c === '>' && s.buf === '--') s.mode = 'data';
          s.buf = (s.buf + c).slice(-2);
          break;
        case 'tagname':
          if (isSpace(c) || c === '/') { s.tag = s.buf.toLowerCase(); s.mode = 'beforeattr'; } else if (c === '>') { s.tag = s.buf.toLowerCase(); this.#endStartTag(); } else s.buf += c;
          break;
        case 'beforeattr':
          if (isSpace(c) || c === '/') break;
          if (c === '>') this.#endStartTag(); else { s.mode = 'attrname'; s.buf = c; }
          break;
        case 'attrname':
          if (isSpace(c)) { s.attr = s.buf.toLowerCase(); s.mode = 'afterattrname'; } else if (c === '=') { s.attr = s.buf.toLowerCase(); s.mode = 'beforevalue'; } else if (c === '>') { s.attr = ''; this.#endStartTag(); } else if (c === '/') { s.attr = ''; s.mode = 'beforeattr'; } else s.buf += c;
          break;
        case 'afterattrname':
          if (isSpace(c)) break;
          if (c === '=') s.mode = 'beforevalue'; else if (c === '>') this.#endStartTag(); else if (c === '/') { s.attr = ''; s.mode = 'beforeattr'; } else { s.mode = 'attrname'; s.buf = c; }
          break;
        case 'beforevalue':
          if (isSpace(c)) break;
          if (c === '"' || c === "'") { s.mode = 'valueq'; s.quote = c; s.prefix = ''; s.frozen = false; } else if (c === '>') this.#endStartTag(); else { s.mode = 'valueunq'; s.prefix = c; s.frozen = false; }
          break;
        case 'valueq':
          if (c === s.quote) { s.mode = 'beforeattr'; s.attr = ''; s.quote = ''; } else this.addPrefix(c);
          break;
        case 'valueunq':
          if (isSpace(c)) { s.mode = 'beforeattr'; s.attr = ''; } else if (c === '>') this.#endStartTag(); else this.addPrefix(c);
          break;
        case 'raw': {
          // Ищем «</script» или «</style» (без учёта регистра) и закрывающий символ.
          const end = '</' + s.raw;
          if (c === '<') s.buf = '<';
          else if (s.buf) {
            s.buf += c;
            if (s.buf.length <= end.length) { if (!end.startsWith(s.buf.toLowerCase())) s.buf = ''; } else {
              if (isSpace(c) || c === '/' || c === '>') { s.mode = c === '>' ? 'data' : 'closetag'; s.raw = ''; s.tag = ''; }
              s.buf = '';
            }
          }
          break;
        }
        default:
          break;
      }
    }
  }

  #endStartTag() {
    const s = this.s;
    if (s.tag === 'script' || s.tag === 'style') { s.mode = 'raw'; s.raw = s.tag; s.buf = ''; } else { s.mode = 'data'; s.raw = ''; }
    s.attr = ''; s.quote = ''; s.prefix = ''; s.frozen = false;
    if (s.mode === 'data') s.tag = '';
  }
}

// ---------------------------------------------------------------------------------------------
// Разбор мустачей и путей
// ---------------------------------------------------------------------------------------------

function tokenize(source, name) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const countLines = (s) => { for (const ch of s) if (ch === '\n') line += 1; };
  while (i < source.length) {
    const open = source.indexOf('{{', i);
    if (open < 0) { tokens.push({ type: 'text', value: source.slice(i), line }); break; }
    if (open > i) { const value = source.slice(i, open); tokens.push({ type: 'text', value, line }); countLines(value); }
    const triple = source.startsWith('{{{', open);
    const start = open + (triple ? 3 : 2);
    const closer = triple ? '}}}' : '}}';
    const close = source.indexOf(closer, start);
    if (close < 0) throw new TemplateError('не закрыта подстановка «{{»', { name, line });
    const inner = source.slice(start, close);
    tokens.push({ type: 'tag', triple, inner: inner.trim(), line });
    countLines(inner);
    i = close + closer.length;
  }
  return tokens;
}

/** Путь: this, this.a, @root.a.b, @index, @first, @last, a.b.0 */
function parsePath(text, ctx) {
  const parts = text.split('.');
  const head = parts[0];
  let root;
  let segs;
  if (head === 'this') { root = 'this'; segs = parts.slice(1); } else if (head === '@root') { root = 'root'; segs = parts.slice(1); } else if (head === '@index' || head === '@first' || head === '@last') {
    if (parts.length > 1) throw new TemplateError(`у ${head} не бывает вложенных полей`, ctx);
    return { root: head.slice(1), segs: [], text };
  } else { root = 'this'; segs = parts; }
  for (const seg of segs) {
    if (!SEGMENT.test(seg)) throw new TemplateError(`недопустимое имя «${seg.slice(0, 40)}» в «${text.slice(0, 60)}»`, ctx);
    if (RESERVED.has(seg)) throw new TemplateError(`имя «${seg}» запрещено`, ctx);
  }
  return { root, segs, text };
}

const STRING_ARG = /^(?:'([^'\\]*)'|"([^"\\]*)")$/;
function parseStringArg(text, ctx) {
  const m = STRING_ARG.exec(text);
  if (!m) throw new TemplateError(`ожидалась строка в кавычках, получено «${text.slice(0, 40)}»`, ctx);
  return m[1] ?? m[2];
}

/** Аргументы {{t 'key' a=b c='x' n=3}} -> { key, params }. */
function parseTranslation(inner, ctx) {
  const rest = inner.slice(1).trim();
  const m = /^('[^'\\]*'|"[^"\\]*")\s*(.*)$/s.exec(rest);
  if (!m) throw new TemplateError('после t нужен ключ перевода в кавычках', ctx);
  const key = parseStringArg(m[1], ctx);
  const params = [];
  const argRe = /([A-Za-z_][A-Za-z0-9_]*)=('[^'\\]*'|"[^"\\]*"|-?\d+(?:\.\d+)?|[^\s]+)/y;
  let tail = m[2];
  let pos = 0;
  while (pos < tail.length) {
    if (/\s/.test(tail[pos])) { pos += 1; continue; }
    argRe.lastIndex = pos;
    const am = argRe.exec(tail);
    if (!am) throw new TemplateError(`не разобрать параметр перевода «${tail.slice(pos, pos + 30)}»`, ctx);
    const [, pname, raw] = am;
    if (RESERVED.has(pname)) throw new TemplateError(`имя параметра «${pname}» запрещено`, ctx);
    let param;
    if (STRING_ARG.test(raw)) param = { name: pname, literal: parseStringArg(raw, ctx) };
    else if (/^-?\d+(?:\.\d+)?$/.test(raw)) param = { name: pname, literal: Number(raw) };
    else param = { name: pname, path: parsePath(raw, ctx) };
    params.push(param);
    pos = argRe.lastIndex;
  }
  return { key, params };
}

// ---------------------------------------------------------------------------------------------
// Исполнение
// ---------------------------------------------------------------------------------------------

const getOwn = (obj, key) => (obj !== null && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined);

function lookup(frame, path) {
  let value;
  switch (path.root) {
    case 'this': value = frame.ctx; break;
    case 'root': value = frame.root; break;
    case 'index': return frame.loop ? frame.loop.index : undefined;
    case 'first': return frame.loop ? frame.loop.first : undefined;
    case 'last': return frame.loop ? frame.loop.last : undefined;
    default: return undefined;
  }
  for (const seg of path.segs) value = getOwn(value, seg);
  return value;
}

const truthy = (v) => (Array.isArray(v) ? v.length > 0 : !!v);
/** Примитивы выводятся как есть, объекты, массивы и функции дают пустую строку. */
const toText = (v) => (typeof v === 'string' ? v : ['number', 'bigint', 'boolean'].includes(typeof v) ? String(v) : '');

function emit(text, mode) {
  if (mode === 'raw') return text;
  if (mode === 'url') return escapeHtml(sanitizeUrl(text));
  return escapeHtml(text);
}

function buildNodes(nodes) {
  const fns = nodes.map(buildNode);
  return (frame, env, out) => { for (const fn of fns) fn(frame, env, out); };
}

function buildNode(node) {
  switch (node.type) {
    case 'text': return (f, e, out) => { out.push(node.value); };
    case 'out': return (f, e, out) => { out.push(emit(toText(lookup(f, node.path)), node.mode)); };
    case 'json': return (f, e, out) => {
      const json = jsonForScript(lookup(f, node.path));
      out.push(node.attr ? escapeHtml(json) : json);
    };
    case 't': return (f, e, out) => {
      const params = Object.create(null);
      for (const p of node.params) params[p.name] = p.literal !== undefined ? p.literal : lookup(f, p.path);
      const text = e.t ? e.t(node.key, params) : node.key;
      out.push(emit(toText(text), node.mode));
    };
    case 'partial': return (f, e, out) => { node.render(f, e, out); };
    case 'content': return (f, e, out) => { out.push(e.content ?? ''); };
    case 'head': return (f, e, out) => { out.push(e.head ?? ''); };
    case 'if':
    case 'unless': {
      const thenFn = buildNodes(node.then);
      const elseFn = buildNodes(node.else);
      const flip = node.type === 'unless';
      return (f, e, out) => { (truthy(lookup(f, node.path)) !== flip ? thenFn : elseFn)(f, e, out); };
    }
    case 'each': {
      const body = buildNodes(node.body);
      const elseFn = buildNodes(node.else);
      return (f, e, out) => {
        const list = lookup(f, node.path);
        if (!list && list !== 0 || list === 0 || list === '') return elseFn(f, e, out);
        if (!Array.isArray(list)) throw new TemplateError(`{{#each ${node.path.text}}}: нужен массив`, { name: node.name, line: node.line });
        if (!list.length) return elseFn(f, e, out);
        list.forEach((item, index) => {
          body({ ctx: item, root: f.root, loop: { index, first: index === 0, last: index === list.length - 1 } }, e, out);
        });
        return undefined;
      };
    }
    default: throw new Error(`неизвестный узел ${node.type}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Компиляция
// ---------------------------------------------------------------------------------------------

const BLOCKS = { '#if': 'if', '#unless': 'unless', '#each': 'each' };

/**
 * Компилирует шаблон. options:
 *   name: имя для сообщений об ошибках;
 *   resolvePartial(name) -> Promise<{ id, source }>: поиск частичного шаблона (id для защиты от циклов);
 *   id, stack, depth: служебные (рекурсия по частичным шаблонам).
 * Возвращает { render(ctx, env) -> string, layout: имя каркаса или null }.
 * env: { t(key, params), content (для {{@content}}), head (HTML для {{head}}) }.
 */
export async function compileTemplate(source, { name = 'шаблон', resolvePartial, id = name, stack = [], depth = 0, memo = new Map() } = {}) {
  if (typeof source !== 'string' || source.length > MAX_SOURCE) throw new TemplateError('шаблон не строка или больше 1 МБ', { name });
  if (depth > MAX_DEPTH) throw new TemplateError('слишком глубокая вложенность частичных шаблонов', { name });
  const tokens = tokenize(source, name);
  const tracker = new HtmlTracker();
  const root = { nodes: [] };
  const open = []; // открытые блоки: { type, node, branch, startSnap, thenSnap, line }
  let current = root.nodes;
  let layout = null;
  let started = false; // встретилось ли что-то кроме пробелов (для {{layout}})

  const at = (line) => ({ name, line });
  const sameState = (a, b) => `${a.mode}|${a.tag}|${a.raw}|${a.attr}|${a.quote}` === `${b.mode}|${b.tag}|${b.raw}|${b.attr}|${b.quote}`;

  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti];
    if (tok.type === 'text') {
      if (BANNED_TEXT.test(tok.value)) throw new TemplateError('недопустимая конструкция HTML (<!-->, --!>, noscript, xmp, iframe, noembed, noframes, plaintext): автомат контекста расходится с браузером', at(tok.line));
      if ((RAW_MODES.has(tracker.s.raw) && tok.value.includes('<!--')) || /<(?:script|style)\b[^>]*>[^]*<!--/i.test(tok.value)) throw new TemplateError('<!-- внутри <script> и <style> запрещён', at(tok.line));
      if (tok.value.trim()) started = true;
      tracker.feed(tok.value);
      current.push({ type: 'text', value: tok.value });
      continue;
    }
    const ctx = at(tok.line);
    const inner = tok.inner;
    const pos = tracker.position();

    /** Проверка места подстановки. kind: value | json | structural. Возвращает режим вывода. */
    const place = (kind, { triple = false } = {}) => {
      if (pos.kind === 'text') return 'html';
      if (pos.kind === 'tag') throw new TemplateError('подстановка внутри тега вне значения атрибута запрещена (значение атрибута должно быть в кавычках)', ctx);
      if (pos.kind === 'script') {
        if (kind === 'json') return 'html';
        throw new TemplateError('в <script> разрешена только {{json ...}}', ctx);
      }
      if (pos.kind === 'style') throw new TemplateError('в <style> подстановки запрещены', ctx);
      // значение атрибута
      if (kind === 'structural') throw new TemplateError('частичные шаблоны, {{@content}} и {{head}} нельзя вставлять в атрибут', ctx);
      if (!pos.quote) throw new TemplateError('значение атрибута должно быть в кавычках', ctx);
      if (pos.tag === 'meta' && pos.attr === 'content') throw new TemplateError('в <meta content> подстановки запрещены (refresh даёт открытый редирект)', ctx);
      if (FORBIDDEN_ATTRS.has(pos.attr)) throw new TemplateError(`в атрибут ${pos.attr} подстановки запрещены`, ctx);
      if (kind === 'json') return 'html';
      if (pos.attr.startsWith('on')) throw new TemplateError(`в атрибут ${pos.attr} разрешена только {{json ...}}`, ctx);
      if (URL_ATTRS.has(pos.attr)) {
        if ((pos.tag === 'script' && pos.attr === 'src') || (pos.tag === 'base' && pos.attr === 'href') || (pos.tag === 'link' && pos.attr === 'href') || (pos.tag === 'object' && pos.attr === 'data') || pos.tag === 'embed') {
          throw new TemplateError(`в <${pos.tag} ${pos.attr}> подстановки запрещены (данные не должны управлять загрузкой кода или стилей)`, ctx);
        }
        if (!pos.frozen) {
          if (pos.prefix === '') {
            const next = tokens[ti + 1];
            const whole = next && next.type === 'text' && next.value.startsWith(pos.quote);
            if (!whole) throw new TemplateError(`значение атрибута ${pos.attr} не может начинаться с подстановки вместе с другим текстом: схему ссылки не проверить`, ctx);
            return triple ? 'raw' : 'url';
          }
          if (!SAFE_URL_START.test(pos.prefix.replace(/^[\x00-\x20]+/, ''))) {
            throw new TemplateError(`значение атрибута ${pos.attr} перед подстановкой должно начинаться с /, #, ?, ./, ../, http://, https:// или mailto:`, ctx);
          }
        }
        if (triple) return 'raw';
        return 'html';
      }
      return 'html';
    };
    const afterOutput = () => { if (pos.kind === 'attr') tracker.bump(); };
    const push = (node) => { current.push(node); started = true; };

    // --- комментарий
    if (!tok.triple && inner.startsWith('!')) continue;

    // --- сырой вывод
    if (tok.triple) {
      place('value', { triple: true });
      push({ type: 'out', path: parsePath(inner, ctx), mode: 'raw' });
      afterOutput();
      continue;
    }

    // --- блоки
    const blockMatch = /^(#if|#unless|#each)\s+(\S+)$/.exec(inner);
    if (blockMatch) {
      if (open.length >= MAX_NESTING) throw new TemplateError('слишком глубокая вложенность блоков', ctx);
      const type = BLOCKS[blockMatch[1]];
      const node = { type, path: parsePath(blockMatch[2], ctx), name, line: tok.line, then: [], else: [], body: [] };
      push(node);
      open.push({ type, node, branch: 'main', startSnap: tracker.snapshot(), thenSnap: null, line: tok.line });
      current = type === 'each' ? node.body : node.then;
      continue;
    }
    if (inner === 'else') {
      const b = open[open.length - 1];
      if (!b || b.branch === 'else') throw new TemplateError('{{else}} вне блока или повторный {{else}}', ctx);
      b.branch = 'else';
      b.thenSnap = tracker.snapshot();
      tracker.restore(b.startSnap);
      current = b.node.else;
      continue;
    }
    const closeMatch = /^\/(if|unless|each)$/.exec(inner);
    if (closeMatch) {
      const b = open.pop();
      if (!b || b.type !== closeMatch[1]) throw new TemplateError(`лишний или неверный {{/${closeMatch[1]}}}`, ctx);
      const endSnap = tracker.snapshot();
      const mainEnd = b.branch === 'else' ? b.thenSnap : endSnap; // состояние в конце первой ветки
      const elseEnd = b.branch === 'else' ? endSnap : b.startSnap; // без {{else}} вторая ветка пуста
      if (b.type === 'each') {
        if (!sameState(mainEnd, b.startSnap) || !sameState(elseEnd, b.startSnap)) throw new TemplateError('тело {{#each}} не должно менять HTML-контекст (открывать или закрывать тег, атрибут, <script>)', ctx);
      } else if (!sameState(mainEnd, elseEnd)) {
        throw new TemplateError(`ветки {{#${b.type}}} по-разному меняют HTML-контекст (открывают или закрывают тег, атрибут, <script>)`, ctx);
      }
      tracker.restore(mainEnd);
      tracker.s.prefix = commonPrefix(mainEnd.prefix, elseEnd.prefix);
      tracker.s.frozen = mainEnd.frozen || elseEnd.frozen;
      current = open.length ? (open[open.length - 1].branch === 'else' ? open[open.length - 1].node.else : open[open.length - 1].type === 'each' ? open[open.length - 1].node.body : open[open.length - 1].node.then) : root.nodes;
      continue;
    }

    // --- каркас
    const layoutMatch = /^layout\s+(\S.*)$/.exec(inner);
    if (layoutMatch) {
      if (started || open.length || layout) throw new TemplateError('{{layout}} допустим только один раз, в самом начале шаблона', ctx);
      layout = parseStringArg(layoutMatch[1].trim(), ctx);
      continue;
    }

    // --- частичный шаблон
    const partialMatch = /^>\s*(\S+)$/.exec(inner);
    if (partialMatch) {
      place('structural');
      if (!resolvePartial) throw new TemplateError('частичные шаблоны здесь не поддерживаются', ctx);
      const partialName = partialMatch[1];
      let resolved;
      try { resolved = await resolvePartial(partialName); } catch (err) { throw new TemplateError(`частичный шаблон «${partialName}»: ${err.message}`, ctx); }
      if (stack.includes(resolved.id) || resolved.id === id) throw new TemplateError(`частичный шаблон «${partialName}» включает сам себя`, ctx);
      let compiled = memo.get(resolved.id);
      if (!compiled) {
        compiled = await compileTemplate(resolved.source, { name: `${partialName}`, resolvePartial, id: resolved.id, stack: [...stack, id], depth: depth + 1, memo });
        memo.set(resolved.id, compiled);
      }
      if (compiled.layout) throw new TemplateError(`в частичном шаблоне «${partialName}» нельзя использовать {{layout}}`, ctx);
      push({ type: 'partial', render: compiled.run });
      continue;
    }

    // --- служебные подстановки
    if (inner === '@content') { place('structural'); push({ type: 'content' }); continue; }
    if (inner === 'head') { place('structural'); push({ type: 'head' }); continue; }

    // --- json
    const jsonMatch = /^json\s+(\S+)$/.exec(inner);
    if (jsonMatch) {
      place('json');
      push({ type: 'json', path: parsePath(jsonMatch[1], ctx), attr: pos.kind === 'attr' });
      afterOutput();
      continue;
    }

    // --- перевод
    if (/^t\s/.test(inner)) {
      const mode = place('value');
      const { key, params } = parseTranslation(inner, ctx);
      push({ type: 't', key, params, mode });
      afterOutput();
      continue;
    }

    // --- обычная подстановка
    if (/^[@A-Za-z_0-9][@A-Za-z_0-9.]*$/.test(inner)) {
      const mode = place('value');
      push({ type: 'out', path: parsePath(inner, ctx), mode });
      afterOutput();
      continue;
    }

    throw new TemplateError(`не разобрать «{{${inner.slice(0, 40)}}}»`, ctx);
  }

  if (open.length) throw new TemplateError(`не закрыт блок {{#${open[open.length - 1].type}}}`, at(open[open.length - 1].line));
  if (tracker.s.mode !== 'data') throw new TemplateError('шаблон заканчивается внутри тега, атрибута, <script>, <style> или комментария', { name });

  const run = buildNodes(root.nodes);
  return {
    layout,
    run,
    render(ctx, env = {}) {
      const out = [];
      run({ ctx, root: ctx, loop: null }, env, out);
      return out.join('');
    },
  };
}
