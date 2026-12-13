// Server-side template engine with no dependencies and no eval: the template is parsed into a tree and run by functions.
//
// Syntax:
//   {{name}}, {{user.name}}   escaped output (& < > " ')
//   {{{raw}}}                 raw output (trusted HTML only)
//   {{json data}}             JSON safe for <script> (the only substitution allowed inside <script>)
//   {{#if x}}..{{else}}..{{/if}}, {{#unless x}}..{{/unless}}   condition by truthiness (an empty array is false)
//   {{#each items}}..{{else}}..{{/each}}   loop; inside: this, @index, @first, @last, @root
//   {{> partial}}             inserts views/partials/partial.html with the current context
//   {{layout 'name'}}         at the start of a page: the page is inserted into views/layouts/name.html
//   {{@content}}              in a layout: the page content
//   {{head}}                  in the layout's <head>: title, description, canonical, hreflang (prepared by the caller)
//   {{t 'key' name=user.name}} translation
//   {{! comment }}
// Expressions are not evaluated. Names are looked up only among the own properties of the current context
// (no parent contexts and no prototypes); @root points to the outer context.
//
// Protection depends on where the substitution sits in the HTML (the template parser tracks this during compilation):
//   - inside <script>, <style> and the on*, srcdoc, srcset attributes substitutions are forbidden, except {{json}}
//     (in <script> and in attributes, not in <style>);
//   - an attribute value must be quoted; substitutions in tag and attribute names are forbidden;
//   - a substitution that fills a whole href, src, action etc. attribute is checked against a whitelist of schemes
//     (http, https, mailto, relative); in such attributes the value cannot start with a substitution
//     together with other text (otherwise the scheme cannot be checked);
//   - {{#if}} and {{#each}} blocks must not change the HTML context (one branch opens a tag, the other does not);
//   - the template and partials must end outside a tag, attribute, <script> and comment.

export class TemplateError extends Error {
  constructor(message, { name, line } = {}) {
    super(`${name ?? 'Template'}${line ? `:${line}` : ''}: ${message}`);
    this.name = 'TemplateError';
    this.template = name;
    this.line = line;
  }
}

const MAX_SOURCE = 1024 * 1024;
const MAX_DEPTH = 20; // partial nesting depth
const MAX_NESTING = 50; // block nesting depth
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const SEGMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+)$/;
const URL_SCHEMES = new Set(['http', 'https', 'mailto']);
// Link attributes: a substitution filling the whole attribute is checked against the scheme.
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'data', 'cite', 'background', 'ping', 'xlink:href', 'manifest']);
// Attributes where any substitution is unsafe.
const FORBIDDEN_ATTRS = new Set(['srcdoc', 'srcset', 'imagesrcset', 'style']);
const BANNED_TEXT = /<!--?>|<!--->|--!>|<\s*(?:noscript|xmp|iframe|noembed|noframes|plaintext)\b/i;
const SVG_ANIM_TAGS = new Set(['set', 'animate', 'animatetransform', 'animatemotion']);
const SVG_ANIM_ATTRS = new Set(['to', 'from', 'by', 'values']);
const RAW_MODES = new Set(['script', 'style']);
const SAFE_URL_START = /^(?:\/|#|\?|\.\.?\/|https?:\/\/|mailto:)/i;

// ---------------------------------------------------------------------------------------------
// Escaping
// ---------------------------------------------------------------------------------------------

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// U+2028 and U+2029 are built from char codes: a raw character in the source breaks the regular expression.
const JSON_UNSAFE = new RegExp('[<>&\'`$' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
/** JSON for insertion into <script> and attributes: < > & and line separators are written as \uXXXX. */
export function jsonForScript(value) {
  const json = JSON.stringify(value) ?? 'null';
  return json.replace(JSON_UNSAFE, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/**
 * Checking a link against a whitelist of schemes. The browser drops tabs and line breaks inside a URL
 * and trims control characters at the edges, so we check the already cleaned string.
 * Allowed: http, https, mailto and relative links. Otherwise "#" is returned.
 */
export function sanitizeUrl(value) {
  const cleaned = String(value).replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(cleaned);
  if (m && !URL_SCHEMES.has(m[1].toLowerCase())) return '#';
  if (/^[\\/]{2}/.test(cleaned)) return '#'; // protocol-relative: a link to another host
  return String(value);
}

/** A value glued to a "/" prefix: it must not start with / or \ (that would give "//host"). */
const sanitizeUrlRest = (value) => (sanitizeUrl(value) === '#' ? '#' : /^[\x00-\x20]*[\\/]/.test(String(value)) ? '' : String(value));

// ---------------------------------------------------------------------------------------------
// Tracking the HTML context while parsing the template
// ---------------------------------------------------------------------------------------------

const commonPrefix = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i += 1; return a.slice(0, i); };
const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
const isLetter = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

/** A small HTML state machine: knows where we are (text, tag, attribute value, script, style). */
class HtmlTracker {
  constructor() {
    this.s = { mode: 'data', tag: '', raw: '', attr: '', quote: '', prefix: '', frozen: false, glue: false, buf: '' };
  }

  snapshot() { return { ...this.s }; }
  restore(snap) { this.s = { ...snap }; }
  key() { const { mode, tag, raw, attr, quote } = this.s; return `${mode}|${tag}|${raw}|${attr}|${quote}`; }
  /** After a substitution the start of the attribute value is no longer known. */
  bump() { this.s.frozen = true; }
  addPrefix(c) { this.s.glue = false; if (!this.s.frozen && this.s.prefix.length < 64) this.s.prefix += c; }

  /** Where the position is: text, script, style, attr (quote is non-empty for a quoted value) or tag. */
  position() {
    const { mode, raw, attr, quote, prefix, frozen, tag } = this.s;
    if (mode === 'data' || mode === 'comment') return { kind: 'text' };
    if (mode === 'raw') return { kind: raw };
    if (mode === 'valueq' || mode === 'valueunq') return { kind: 'attr', attr, quote, prefix, frozen, glue: this.s.glue, tag };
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
          if (c === '"' || c === "'") { s.mode = 'valueq'; s.quote = c; s.prefix = ''; s.frozen = false; s.glue = false; } else if (c === '>') this.#endStartTag(); else { s.mode = 'valueunq'; s.prefix = c; s.frozen = false; s.glue = false; }
          break;
        case 'valueq':
          if (c === s.quote) { s.mode = 'beforeattr'; s.attr = ''; s.quote = ''; } else this.addPrefix(c);
          break;
        case 'valueunq':
          if (isSpace(c)) { s.mode = 'beforeattr'; s.attr = ''; } else if (c === '>') this.#endStartTag(); else this.addPrefix(c);
          break;
        case 'raw': {
          // Look for "</script" or "</style" (case-insensitive) and the closing character.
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
    s.attr = ''; s.quote = ''; s.prefix = ''; s.frozen = false; s.glue = false;
    if (s.mode === 'data') s.tag = '';
  }
}

// ---------------------------------------------------------------------------------------------
// Parsing mustaches and paths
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
    if (close < 0) throw new TemplateError('unclosed substitution "{{"', { name, line });
    const inner = source.slice(start, close);
    tokens.push({ type: 'tag', triple, inner: inner.trim(), line });
    countLines(inner);
    i = close + closer.length;
  }
  // Comments are dropped and the text around them is joined BEFORE any check: a comment inside a word
  // ("<scr{{! x}}ipt>") must not hide it from the checks, since the browser sees the joined text.
  const merged = [];
  for (const t of tokens) {
    if (t.type === 'tag' && !t.triple && t.inner.startsWith('!')) continue;
    const last = merged[merged.length - 1];
    if (t.type === 'text' && last?.type === 'text') last.value += t.value; else merged.push(t);
  }
  return merged;
}

/** Path: this, this.a, @root.a.b, @index, @first, @last, a.b.0 */
function parsePath(text, ctx) {
  const parts = text.split('.');
  const head = parts[0];
  let root;
  let segs;
  if (head === 'this') { root = 'this'; segs = parts.slice(1); } else if (head === '@root') { root = 'root'; segs = parts.slice(1); } else if (head === '@index' || head === '@first' || head === '@last') {
    if (parts.length > 1) throw new TemplateError(`${head} cannot have nested fields`, ctx);
    return { root: head.slice(1), segs: [], text };
  } else { root = 'this'; segs = parts; }
  for (const seg of segs) {
    if (!SEGMENT.test(seg)) throw new TemplateError(`invalid name "${seg.slice(0, 40)}" in "${text.slice(0, 60)}"`, ctx);
    if (RESERVED.has(seg)) throw new TemplateError(`name "${seg}" is forbidden`, ctx);
  }
  return { root, segs, text };
}

const STRING_ARG = /^(?:'([^'\\]*)'|"([^"\\]*)")$/;
function parseStringArg(text, ctx) {
  const m = STRING_ARG.exec(text);
  if (!m) throw new TemplateError(`expected a quoted string, got "${text.slice(0, 40)}"`, ctx);
  return m[1] ?? m[2];
}

/** Arguments {{t 'key' a=b c='x' n=3}} -> { key, params }. */
function parseTranslation(inner, ctx) {
  const rest = inner.slice(1).trim();
  const m = /^('[^'\\]*'|"[^"\\]*")\s*(.*)$/s.exec(rest);
  if (!m) throw new TemplateError('t must be followed by a quoted translation key', ctx);
  const key = parseStringArg(m[1], ctx);
  const params = [];
  const argRe = /([A-Za-z_][A-Za-z0-9_]*)=('[^'\\]*'|"[^"\\]*"|-?\d+(?:\.\d+)?|[^\s]+)/y;
  let tail = m[2];
  let pos = 0;
  while (pos < tail.length) {
    if (/\s/.test(tail[pos])) { pos += 1; continue; }
    argRe.lastIndex = pos;
    const am = argRe.exec(tail);
    if (!am) throw new TemplateError(`cannot parse translation parameter "${tail.slice(pos, pos + 30)}"`, ctx);
    const [, pname, raw] = am;
    if (RESERVED.has(pname)) throw new TemplateError(`parameter name "${pname}" is forbidden`, ctx);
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
// Execution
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
/** Primitives are output as is; objects, arrays and functions give an empty string. */
const toText = (v) => (typeof v === 'string' ? v : ['number', 'bigint', 'boolean'].includes(typeof v) ? String(v) : '');

function emit(text, mode) {
  if (mode === 'raw') return text;
  if (mode === 'url') return escapeHtml(sanitizeUrl(text));
  if (mode === 'urlrel') return escapeHtml(sanitizeUrlRest(text));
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
        if (!Array.isArray(list)) throw new TemplateError(`{{#each ${node.path.text}}}: an array is required`, { name: node.name, line: node.line });
        if (!list.length) return elseFn(f, e, out);
        list.forEach((item, index) => {
          body({ ctx: item, root: f.root, loop: { index, first: index === 0, last: index === list.length - 1 } }, e, out);
        });
        return undefined;
      };
    }
    default: throw new Error(`unknown node ${node.type}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------------------------

const BLOCKS = { '#if': 'if', '#unless': 'unless', '#each': 'each' };

/**
 * Compiles a template. options:
 *   name: name for error messages;
 *   resolvePartial(name) -> Promise<{ id, source }>: partial lookup (id is for cycle protection);
 *   id, stack, depth: internal (recursion over partials).
 * Returns { render(ctx, env) -> string, layout: layout name or null }.
 * env: { t(key, params), content (for {{@content}}), head (HTML for {{head}}) }.
 */
// Extra constructs refused for templates of installed themes (strict mode): markup whose parsing differs between the
// browser and any scanner (comments, CDATA, processing instructions, RCDATA and raw-text elements).
const STRICT_BANNED = /<\s*(?:!(?!doctype\s+html\s*>)|\?)|<\s*\/?\s*(?:textarea|title|style|script|link)\b/i;

export async function compileTemplate(source, { name = 'template', resolvePartial, id = name, stack = [], depth = 0, memo = new Map(), strict = false } = {}) {
  if (typeof source !== 'string' || source.length > MAX_SOURCE) throw new TemplateError('template is not a string or is larger than 1 MB', { name });
  if (depth > MAX_DEPTH) throw new TemplateError('partials are nested too deeply', { name });
  const tokens = tokenize(source, name);
  const tracker = new HtmlTracker();
  const root = { nodes: [] };
  const open = []; // open blocks: { type, node, branch, startSnap, thenSnap, line }
  let current = root.nodes;
  let layout = null;
  let started = false; // whether anything other than whitespace has been seen (for {{layout}})

  const at = (line) => ({ name, line });
  const sameState = (a, b) => `${a.mode}|${a.tag}|${a.raw}|${a.attr}|${a.quote}` === `${b.mode}|${b.tag}|${b.raw}|${b.attr}|${b.quote}`;

  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti];
    if (tok.type === 'text') {
      if (strict && STRICT_BANNED.test(tok.value)) throw new TemplateError('comments, <?, <![CDATA[, <!ENTITY, <textarea>, <title>, <style>, <script> and <link> are not allowed in templates of an installed theme', at(tok.line));
      if (BANNED_TEXT.test(tok.value)) throw new TemplateError('unsupported HTML construct (<!-->, --!>, noscript, xmp, iframe, noembed, noframes, plaintext): the context state machine would diverge from the browser', at(tok.line));
      if ((RAW_MODES.has(tracker.s.raw) && tok.value.includes('<!--')) || /<(?:script|style)\b[^>]*>[^]*<!--/i.test(tok.value)) throw new TemplateError('<!-- inside <script> and <style> is forbidden', at(tok.line));
      if (tok.value.trim()) started = true;
      tracker.feed(tok.value);
      current.push({ type: 'text', value: tok.value });
      continue;
    }
    const ctx = at(tok.line);
    const inner = tok.inner;
    const pos = tracker.position();
    // A block or partial inside a tag could rebuild a tag or attribute name out of pieces the checks cannot see.
    if (strict && !tok.triple && pos.kind === 'tag' && /^(?:#|\/|else\b|>)/.test(inner)) throw new TemplateError('blocks and partials are not allowed inside a tag in templates of an installed theme', ctx);

    /** Checking where the substitution sits. kind: value | json | structural. Returns the output mode. */
    const place = (kind, { triple = false } = {}) => {
      if (pos.kind === 'text') return 'html';
      if (pos.kind === 'tag') throw new TemplateError('a substitution inside a tag outside an attribute value is forbidden (an attribute value must be quoted)', ctx);
      if (pos.kind === 'script') {
        if (kind === 'json') return 'html';
        throw new TemplateError('only {{json ...}} is allowed in <script>', ctx);
      }
      if (pos.kind === 'style') throw new TemplateError('substitutions are forbidden in <style>', ctx);
      // attribute value
      if (kind === 'structural') throw new TemplateError('partials, {{@content}} and {{head}} cannot be inserted into an attribute', ctx);
      if (!pos.quote) throw new TemplateError('an attribute value must be quoted', ctx);
      if (pos.tag === 'meta' && pos.attr === 'content') throw new TemplateError('substitutions are forbidden in <meta content> (refresh gives an open redirect)', ctx);
      if (SVG_ANIM_TAGS.has(pos.tag) && SVG_ANIM_ATTRS.has(pos.attr)) throw new TemplateError(`substitutions are forbidden in <${pos.tag} ${pos.attr}> (it can set a link to a script URL)`, ctx);
      if (FORBIDDEN_ATTRS.has(pos.attr)) throw new TemplateError(`substitutions are forbidden in the ${pos.attr} attribute`, ctx);
      if (kind === 'json') return 'html';
      if (triple) throw new TemplateError('raw output {{{ }}} is forbidden inside an attribute value: it could break out of the attribute', ctx);
      if (pos.attr.startsWith('on')) throw new TemplateError(`only {{json ...}} is allowed in the ${pos.attr} attribute`, ctx);
      if (URL_ATTRS.has(pos.attr)) {
        if (pos.tag === 'script' || pos.tag === 'use' || (pos.tag === 'base' && pos.attr === 'href') || (pos.tag === 'link' && pos.attr === 'href') || (pos.tag === 'object' && pos.attr === 'data') || pos.tag === 'embed') {
          throw new TemplateError(`in <${pos.tag} ${pos.attr}> substitutions are forbidden (data must not control loading of code or styles)`, ctx);
        }
        if (!pos.frozen) {
          if (pos.prefix === '') {
            const next = tokens[ti + 1];
            const whole = next && next.type === 'text' && next.value.startsWith(pos.quote);
            if (!whole) throw new TemplateError(`the value of attribute ${pos.attr} cannot start with a substitution together with other text: the link scheme cannot be checked`, ctx);
            if (pos.glue) { tracker.s.glue = true; return 'urlrel'; } // an earlier block may have written a lone "/"
            return 'url';
          }
          if (!SAFE_URL_START.test(pos.prefix.replace(/^[\x00-\x20]+/, ''))) {
            throw new TemplateError(`the value of attribute ${pos.attr} must start with /, #, ?, ./, ../, http://, https:// or mailto: before the substitution`, ctx);
          }
        }
        // "/" + a value that itself starts with / or \ would make a protocol-relative link ("//host").
        // The same holds for consecutive substitutions: the first may be empty, and the second glued to the "/".
        if (pos.glue || (!pos.frozen && /^[\x00-\x20]*[\\/][\t\n\r]*$/.test(pos.prefix))) { tracker.s.glue = true; return 'urlrel'; }
        return 'html';
      }
      return 'html';
    };
    const afterOutput = () => { if (pos.kind === 'attr') tracker.bump(); };
    const push = (node) => { current.push(node); started = true; };

    // --- comment
    if (!tok.triple && inner.startsWith('!')) continue;

    // --- raw output
    if (tok.triple) {
      place('value', { triple: true });
      push({ type: 'out', path: parsePath(inner, ctx), mode: 'raw' });
      afterOutput();
      continue;
    }

    // --- blocks
    const blockMatch = /^(#if|#unless|#each)\s+(\S+)$/.exec(inner);
    if (blockMatch) {
      if (open.length >= MAX_NESTING) throw new TemplateError('blocks are nested too deeply', ctx);
      const type = BLOCKS[blockMatch[1]];
      const node = { type, path: parsePath(blockMatch[2], ctx), name, line: tok.line, then: [], else: [], body: [] };
      push(node);
      open.push({ type, node, branch: 'main', startSnap: tracker.snapshot(), thenSnap: null, line: tok.line });
      current = type === 'each' ? node.body : node.then;
      continue;
    }
    if (inner === 'else') {
      const b = open[open.length - 1];
      if (!b || b.branch === 'else') throw new TemplateError('{{else}} outside a block or a repeated {{else}}', ctx);
      b.branch = 'else';
      b.thenSnap = tracker.snapshot();
      tracker.restore(b.startSnap);
      current = b.node.else;
      continue;
    }
    const closeMatch = /^\/(if|unless|each)$/.exec(inner);
    if (closeMatch) {
      const b = open.pop();
      if (!b || b.type !== closeMatch[1]) throw new TemplateError(`unexpected or mismatched {{/${closeMatch[1]}}}`, ctx);
      const endSnap = tracker.snapshot();
      const mainEnd = b.branch === 'else' ? b.thenSnap : endSnap; // state at the end of the first branch
      const elseEnd = b.branch === 'else' ? endSnap : b.startSnap; // without {{else}} the second branch is empty
      if (b.type === 'each') {
        if (!sameState(mainEnd, b.startSnap) || !sameState(elseEnd, b.startSnap)) throw new TemplateError('the {{#each}} body must not change the HTML context (open or close a tag, attribute, <script>)', ctx);
      } else if (!sameState(mainEnd, elseEnd)) {
        throw new TemplateError(`the branches of {{#${b.type}}} change the HTML context differently (open or close a tag, attribute, <script>)`, ctx);
      }
      tracker.restore(mainEnd);
      tracker.s.prefix = commonPrefix(mainEnd.prefix, elseEnd.prefix);
      tracker.s.frozen = mainEnd.frozen || elseEnd.frozen;
      // Branches that wrote different text leave the start of the value unknown: a lone "/" may or may not be there.
      tracker.s.glue = mainEnd.glue || elseEnd.glue || mainEnd.prefix !== elseEnd.prefix;
      current = open.length ? (open[open.length - 1].branch === 'else' ? open[open.length - 1].node.else : open[open.length - 1].type === 'each' ? open[open.length - 1].node.body : open[open.length - 1].node.then) : root.nodes;
      continue;
    }

    // --- layout
    const layoutMatch = /^layout\s+(\S.*)$/.exec(inner);
    if (layoutMatch) {
      if (started || open.length || layout) throw new TemplateError('{{layout}} is allowed only once, at the very start of the template', ctx);
      layout = parseStringArg(layoutMatch[1].trim(), ctx);
      continue;
    }

    // --- partial
    const partialMatch = /^>\s*(\S+)$/.exec(inner);
    if (partialMatch) {
      place('structural');
      if (!resolvePartial) throw new TemplateError('partials are not supported here', ctx);
      const partialName = partialMatch[1];
      let resolved;
      try { resolved = await resolvePartial(partialName); } catch (err) { throw new TemplateError(`partial "${partialName}": ${err.message}`, ctx); }
      if (stack.includes(resolved.id) || resolved.id === id) throw new TemplateError(`partial "${partialName}" includes itself`, ctx);
      let compiled = memo.get(resolved.id);
      if (!compiled) {
        compiled = await compileTemplate(resolved.source, { name: `${partialName}`, resolvePartial, id: resolved.id, stack: [...stack, id], depth: depth + 1, memo, strict });
        memo.set(resolved.id, compiled);
      }
      if (compiled.layout) throw new TemplateError(`{{layout}} cannot be used in partial "${partialName}"`, ctx);
      push({ type: 'partial', render: compiled.run });
      continue;
    }

    // --- special substitutions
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

    // --- translation
    if (/^t\s/.test(inner)) {
      const mode = place('value');
      const { key, params } = parseTranslation(inner, ctx);
      push({ type: 't', key, params, mode });
      afterOutput();
      continue;
    }

    // --- ordinary substitution
    if (/^[@A-Za-z_0-9][@A-Za-z_0-9.]*$/.test(inner)) {
      const mode = place('value');
      push({ type: 'out', path: parsePath(inner, ctx), mode });
      afterOutput();
      continue;
    }

    throw new TemplateError(`cannot parse "{{${inner.slice(0, 40)}}}"`, ctx);
  }

  if (open.length) throw new TemplateError(`unclosed block {{#${open[open.length - 1].type}}}`, at(open[open.length - 1].line));
  if (tracker.s.mode !== 'data') throw new TemplateError('the template ends inside a tag, attribute, <script>, <style> or comment', { name });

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
