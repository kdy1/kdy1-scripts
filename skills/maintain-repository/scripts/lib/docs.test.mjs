import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentFacts, extractFacts } from './docs.mjs';
import { withRepository } from './fixtures.mjs';

const facts = (text) => extractFacts(text).map(({ kind, value }) => `${kind} ${value}`);

test('extracts local links, paths in code, and package scripts', () => {
  assert.deepEqual(facts('[a](docs/a.md#top) ![b](<b c.png>) [d](d_(1).md "title")\n[ref]: ../e.md\n'
    + 'Run `pnpm run build:all` in `./src/app.ts:12`.\n```sh\nnpm run test\ncat src/other.ts\n```'), [
    'link docs/a.md', 'link b c.png', 'link d_(1).md', 'link ../e.md', 'script build:all', 'path src/app.ts', 'script test']);
});

test('ignores URLs, site routes, placeholders, and links in code', () => {
  assert.deepEqual(facts('[a](https://a.dev) [b](/guide) [c](#top) [d](mailto:x@y.dev) `[e](e.md)`\n'
    + '`src/<name>.ts` `src/*.ts` `/etc/hosts` `https://a.dev/x`\n````md\n```\n[f](f.md)\n```\n````'), []);
});

test('finds what does not exist', () => withRepository({
  'README.md': '[ok](docs/a.md) [page](docs/a) [dir](docs/) [space](my%20file.md) [gone](docs/b.md) [issues](../../issues)\n'
    + '`src/a.ts` `src/gone.ts` `src/out/x.js` `owner/repo` `lib/x.ts` `npm run build` `npm run gone`',
  'docs/a.md': '[up](../README.md) [gone](../gone.md) `src/gone.ts`',
  'CHANGELOG.md': '[gone](old.md)',
  'my file.md': '',
  'src/a.ts': '',
  'lib/README.md': '',
  'packages/p/lib/x.ts': '',
  'package.json': '{"scripts": {"build": "x"}}',
  '.gitignore': 'src/out/\n',
}, async (root) => {
  assert.deepEqual(await documentFacts(root, []), {
    documents: 4,
    missingLinks: [{ target: 'docs/b.md', places: ['README.md:1'] }, { target: '../gone.md', places: ['docs/a.md:1'] }],
    missingPaths: [{ path: 'src/gone.ts', places: ['README.md:2', 'docs/a.md:1'] }],
    missingScripts: [{ script: 'gone', places: ['README.md:2'] }],
  });
}));
