import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyLink, extractLinks } from './links.mjs';

const links = (text) => [...extractLinks(text).keys()];

test('extracts URLs from Markdown and prose', () => {
  assert.deepEqual(links(`See [a](https://a.dev/x) and https://b.dev/y.
[wiki](https://en.wikipedia.org/wiki/A_(b)), <https://c.dev>, **https://d.dev/z**
[![badge](https://e.dev/b.svg)](https://e.dev/) https://f.dev/?a=1&amp;b=2`), [
    'https://a.dev/x', 'https://b.dev/y', 'https://en.wikipedia.org/wiki/A_(b)', 'https://c.dev',
    'https://d.dev/z', 'https://e.dev/b.svg', 'https://e.dev/', 'https://f.dev/?a=1&b=2']);
});

test('checks a page one time for all its fragments', () => {
  assert.deepEqual([...extractLinks('https://a.dev/x#one\nhttps://a.dev/x#two')], [['https://a.dev/x', 1]]);
});

test('skips local hosts, examples, templates, and credentials', () => {
  assert.deepEqual(links(`http://localhost:3000 http://127.0.0.1/x https://api.example.com/x http://intranet/x
https://a.dev/$NAME https://a.dev/... https://a.dev/{id} https://user:secret@a.dev/ https://x.internal/`), []);
});

test('only a missing page or host is broken', () => {
  const url = 'https://a.dev/x';
  const classify = (result) => classifyLink(result, url);
  assert.equal(classify({ status: 404 }), 'broken');
  assert.equal(classify({ error: 'ENOTFOUND' }), 'broken');
  assert.equal(classify({ error: 'TimeoutError' }), 'uncertain');
  assert.equal(classify({ status: 403 }), 'uncertain');
  assert.equal(classify({ status: 200, finalUrl: url }), 'ok');
  assert.equal(classify({ status: 200, finalUrl: 'https://a.dev/new' }), 'redirected');
  assert.equal(classifyLink({ status: 200, finalUrl: 'https://a.dev/' }, 'https://a.dev'), 'ok');
});
