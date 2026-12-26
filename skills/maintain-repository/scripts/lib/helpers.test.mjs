import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFunctions, groupFunctions } from './helpers.mjs';

const find = (path, text, minLines = 3) => findFunctions(path, text, minLines);
const names = (path, text) => find(path, text).map((item) => [item.name, item.line, item.lines]);

test('finds functions of each language', () => {
  assert.deepEqual(names('a.ts', `
export async function one({ a }: { a: string }): Promise<void> {
  // }
  const text = "}";
  return text;
}
export const two = (x) => {
  return { x };
};
const three = (x) => x;
`), [['one', 2, 4], ['two', 7, 3]]);
  assert.deepEqual(names('a.rs', `
impl<'a> X<'a> {
    pub(crate) fn one(&self, c: char) -> bool {
        c == '{'
    }
    fn two(&self);
}
`), [['one', 3, 3]]);
  assert.deepEqual(names('a.go', 'func (s *S) One(x int) (int, error) {\n\treturn x, nil\n}\n'), [['One', 1, 3]]);
  assert.deepEqual(names('a.py', `
class A:
    def one(self, x: dict = {}) -> int:
        y = 1

        return y
    def two(self): return 1
z = 1
`), [['one', 3, 3]]);
});

test('identical bodies match across names, layout, and comments, but not across strings', () => {
  const functions = [
    ...find('a.js', 'function trim(x) {\n  return x.trim();\n}\n'),
    ...find('b.js', '  function strip(x) {\n    // note\n    return x.trim();\n  }\n'),
    ...find('c.js', 'function one() {\n  return "a";\n}\n'),
    ...find('d.js', 'function one() {\n  return "b";\n}\n'),
  ];
  const { identical, sameName } = groupFunctions(functions);
  assert.deepEqual(identical.map((group) => group.copies.map((copy) => copy.path)), [['a.js', 'b.js']]);
  assert.deepEqual(sameName.map((group) => group.name), ['one']);
});

test('copies in one file are not reported', () => {
  const body = '(x) {\n  return x.trim();\n}\n';
  assert.deepEqual(groupFunctions(find('a.js', `function a${body}function b${body}`)).identical, []);
});

test('a long file stays fast', () => {
  // Work that grows with the square of the file length needs minutes here.
  const start = performance.now();
  const functions = find('a.js', 'function f(x) {\n  y();\n}\n'.repeat(50_000));
  assert.equal(functions.at(-1).line, 149_998);
  assert.ok(performance.now() - start < 20_000);
});
