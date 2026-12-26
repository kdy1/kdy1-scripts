// helpers: functions that several files define.

import { getOrAdd } from './common.mjs';
import { sourceFiles } from './large-files.mjs';

const JS = {
  define: /^([ \t]*)(?:export\s+)?(?:default\s+)?(?:(?:async\s+)?function\s*\*?\s*([\w$]+)|(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?=(?:<[^>\n]*>\s*)?\([^\n]*(?:=>|$)))/gm,
  skip: /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g,
};
const LANGUAGES = {
  js: JS,
  rs: {
    define: /^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)/gm,
    skip: /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\\n])'/g,
  },
  go: {
    define: /^()func\s+(?:\([^)]*\)\s*)?(\w+)/gm,
    skip: /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|`[^`]*`|'(?:\\.|[^'\\\n])+'/g,
  },
  py: {
    define: /^([ \t]*)(?:async\s+)?def\s+(\w+)/gm,
    skip: /"""[\s\S]*?"""|'''[\s\S]*?'''|#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
  },
};
const EXTENSIONS = {
  js: 'js', jsx: 'js', mjs: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js', rs: 'rs', go: 'go', py: 'py',
};
const MAX_BODY = 50_000; // Stop where a brace that this search misreads would never close.
const isComment = (token) => /^(\/\/|\/\*|#)/.test(token);

/** Find the end of a function whose signature starts at start. mask has no strings or comments. */
function functionEnd(mask, start, language, indent) {
  if (language === 'py') {
    const body = /:[ \t]*(?:\n|$)/g;
    body.lastIndex = start;
    if (!body.exec(mask)) return -1;
    const next = new RegExp(`^(?![ \\t]{${indent + 1}})[ \\t]*\\S`, 'gm');
    next.lastIndex = body.lastIndex;
    return next.exec(mask)?.index ?? mask.length;
  }
  let parentheses = 0;
  let braces = 0;
  const limit = Math.min(mask.length, start + MAX_BODY);
  for (let index = start; index < limit; index += 1) {
    const char = mask[index];
    if (char === '(' || char === '[') parentheses += 1;
    else if (char === ')' || char === ']') parentheses -= 1;
    else if (char === '{') braces += 1;
    else if (char === '}') {
      braces -= 1;
      if (braces === 0 && parentheses === 0) return index + 1;
    } else if (char === ';' && braces === 0 && parentheses === 0) return -1; // No body.
    if (braces < 0 || parentheses < 0) return -1;
  }
  return -1;
}

/** Find functions with a body of at least minLines lines. This is a search, not a parser. */
export function findFunctions(path, text, minLines) {
  const language = EXTENSIONS[path.split('.').at(-1)];
  if (!language) return [];
  const { define, skip } = LANGUAGES[language];
  const code = text.replace(skip, (token) => (isComment(token) ? token.replace(/[^\n]/g, ' ') : token));
  const mask = text.replace(skip, (token) => token.replace(/[^\n]/g, ' '));
  const functions = [];
  let line = 1;
  let counted = 0;
  for (const match of mask.matchAll(define)) {
    for (; counted < match.index; counted += 1) if (text[counted] === '\n') line += 1;
    const start = match.index + match[0].length;
    const end = functionEnd(mask, start, language, match[1].length);
    if (end < 0) continue;
    const lines = code.slice(start, end).split('\n').filter((row) => row.trim());
    if (lines.length < minLines) continue;
    functions.push({
      name: match[2] ?? match[3], path, line,
      lines: lines.length, topLevel: !match[1], language,
      // The indentation is part of the meaning only in Python.
      body: lines.map((row) => (language === 'py' ? row.slice(match[1].length).trimEnd()
        : row.replace(/\s+/g, ' ').trim())).join('\n'),
    });
  }
  return functions;
}

export function groupFunctions(functions) {
  const place = ({ path, line, name }) => ({ path, line, name });
  const group = (items, key) => {
    const groups = new Map();
    for (const item of items) getOrAdd(groups, `${item.language} ${item[key]}`, () => []).push(item);
    return [...groups.values()].filter((members) => new Set(members.map((item) => item.path)).size > 1);
  };
  const identical = group(functions, 'body');
  const copied = new Set(identical.flat());
  return {
    identical: identical.map((items) => ({ lines: items[0].lines, copies: items.map(place) }))
      .sort((a, b) => b.lines * (b.copies.length - 1) - a.lines * (a.copies.length - 1)),
    // The same name with another body: a variant of one helper, or an unrelated function.
    sameName: group(functions.filter((item) => item.topLevel && item.name !== 'main'), 'name')
      .filter((items) => items.some((item) => !copied.has(item)))
      .map((items) => ({ name: items[0].name, definitions: items.map(place) }))
      .sort((a, b) => b.definitions.length - a.definitions.length),
  };
}

export async function duplicateHelpers(root, { minLines, exclude }) {
  const files = await sourceFiles(root, exclude);
  return {
    files: files.length, minLines,
    ...groupFunctions(files.flatMap(({ path, text }) => findFunctions(path, text, minLines))),
  };
}
