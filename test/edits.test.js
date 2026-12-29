import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEdits, normalizeRelPath, buildIdePrompt, buildIdeMessages, filesForPrompt } from '../src/edits.js';
import { parseDeepSeekSse } from '../src/deepseek-sse.js';

test('parseEdits: raw markdown edit blocks', () => {
  const md = `
Here you go.

**\`src/hello.js\`**
\`\`\`edit path=src/hello.js
export function greet(name) {
  return "Hello " + name;
}
\`\`\`

And a snippet that is not an edit:
\`\`\`js
console.log("not a file");
\`\`\`
`;
  const edits = parseEdits(md);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].path, 'src/hello.js');
  assert.match(edits[0].content, /export function greet/);
  assert.ok(edits[0].content.endsWith('\n'));
  assert.ok(!edits[0].content.includes('not a file'));
});

test('parseEdits: path quoted / alternative info forms', () => {
  const md = [
    '```edit path="styles/main.css"',
    'body { color: red; }',
    '```',
    '',
    '```edit:README.md',
    '# Title',
    '```',
    '',
    '```edit src/app.ts',
    'export const x = 1;',
    '```',
  ].join('\n');
  const edits = parseEdits(md);
  assert.deepEqual(edits.map((e) => e.path), ['styles/main.css', 'README.md', 'src/app.ts']);
});

test('parseEdits: DOM-reconstructed markdown (info lost, bold path above fence)', () => {
  const md = [
    'Sure, updated the file.',
    '',
    'src/app.js',
    '```javascript',
    'const a = 1;',
    '```',
    '',
    'Done.',
  ].join('\n');
  const edits = parseEdits(md);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].path, 'src/app.js');
  assert.equal(edits[0].content, 'const a = 1;\n');
});

test('parseEdits: DOM-reconstructed markdown with info preserved', () => {
  const md = 'edit path=lib/util.py\n```edit path=lib/util.py\ndef f():\n    pass\n```';
  const edits = parseEdits(md);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].path, 'lib/util.py');
});

test('parseEdits: prose before a plain snippet is not treated as a file', () => {
  const md = 'You could change src/app.js like this:\n```js\nfoo();\n```\n';
  assert.equal(parseEdits(md).length, 0);
});

test('parseEdits: later block for the same file wins, unsafe paths ignored', () => {
  const md = [
    '```edit path=../outside.txt',
    'nope',
    '```',
    '```edit path=a.txt',
    'one',
    '```',
    '```edit path=a.txt',
    'two',
    '```',
    '```edit path=C:\\Windows\\evil.txt',
    'nope',
    '```',
  ].join('\n');
  const edits = parseEdits(md);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].path, 'a.txt');
  assert.equal(edits[0].content, 'two\n');
});

test('normalizeRelPath rejects traversal and absolute paths', () => {
  assert.equal(normalizeRelPath('src\\a\\b.js'), 'src/a/b.js');
  assert.equal(normalizeRelPath('./a.js'), 'a.js');
  assert.equal(normalizeRelPath('../a.js'), null);
  assert.equal(normalizeRelPath('a/../../b.js'), null);
  assert.equal(normalizeRelPath('C:\\x\\y.js'), null);
  assert.equal(normalizeRelPath(''), null);
});

test('buildIdePrompt includes context and protocol', () => {
  const prompt = buildIdePrompt({
    userMessage: 'Add a greeting',
    projectName: 'demo',
    active: { path: 'src/index.js', content: 'console.log(1);\n' },
    tree: [{ name: 'src', path: 'src', type: 'dir', children: [{ name: 'index.js', path: 'src/index.js', type: 'file' }] }],
  });
  assert.match(prompt, /^Add a greeting/);
  assert.match(prompt, /Project: demo/);
  assert.match(prompt, /src\/index\.js/);
  assert.match(prompt, /Open in editor: src\/index\.js/);
  assert.match(prompt, /```edit path=src\/hello\.js/);
  assert.match(prompt, /COMPLETE final content/);
});

test('buildIdePrompt includes full project file contents (0.2.1 behavior)', () => {
  const prompt = buildIdePrompt({
    userMessage: 'Explain this',
    projectName: 'demo',
    active: { path: 'src/index.js', content: 'console.log(1);\n' },
    tree: [
      { name: 'src', path: 'src', type: 'dir', children: [{ name: 'index.js', path: 'src/index.js', type: 'file' }] },
      { name: 'lib.js', path: 'lib.js', type: 'file' },
    ],
    files: [
      { path: 'lib.js', content: 'export const answer = 42;\n', truncated: false },
      { path: 'big.txt', content: 'abc`def', truncated: true },
    ],
  });
  assert.match(prompt, /^Explain this/);
  assert.match(prompt, /Project files \(full contents of 2 text files — this is the current code\):/);
  assert.match(prompt, /### lib\.js\n```javascript\nexport const answer = 42;\n```/);
  assert.match(prompt, /### big\.txt \(truncated — file is too large to include in full\)\n```\nabc`def\n```/);
  assert.match(prompt, /Open in editor: src\/index\.js/);
  assert.match(prompt, /\[DeepSeek IDE instructions\]/);
  // includeContext = false keeps the active file but drops project metadata
  const noCtx = buildIdePrompt({ userMessage: 'hi', projectName: 'demo', tree: [], files: [{ path: 'a.js', content: 'x', truncated: false }], includeContext: false });
  assert.doesNotMatch(noCtx, /Project: demo/);
  assert.doesNotMatch(noCtx, /full contents of/);
});

test('buildIdeMessages: system carries context + instructions, user carries the message', () => {
  const msgs = buildIdeMessages({
    userMessage: '  Add a button ',
    projectName: 'demo',
    active: { path: 'src/index.js', content: 'console.log(1);\n' },
    tree: [{ name: 'src', path: 'src', type: 'dir', children: [{ name: 'index.js', path: 'src/index.js', type: 'file' }] }],
    files: [{ path: 'lib.js', content: 'export const answer = 42;\n', truncated: false }],
  });
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[1].role, 'user');
  assert.equal(msgs[1].content, 'Add a button');
  assert.match(msgs[0].content, /\[DeepSeek IDE instructions\]/);
  assert.match(msgs[0].content, /COMPLETE final content/);
  assert.match(msgs[0].content, /Project: demo/);
  assert.match(msgs[0].content, /Open in editor: src\/index\.js/);
  assert.match(msgs[0].content, /### lib\.js/);
  assert.ok(msgs[0].content.includes('export const answer = 42;'));
  assert.ok(msgs[0].content.indexOf('[DeepSeek IDE instructions]') < msgs[0].content.indexOf('[DeepSeek IDE context]'));
  // The user message itself only appears in the user turn.
  assert.ok(!msgs[0].content.includes('Add a button'));
});

test('filesForPrompt truncates long lists', () => {
  const tree = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}.js`, path: `f${i}.js`, type: 'file' }));
  const text = filesForPrompt(tree, 4);
  assert.match(text, /f3\.js/);
  assert.doesNotMatch(text, /\nf4\.js/);
  assert.match(text, /6 more files/);
});

test('parseDeepSeekSse: snapshot + append + sticky bare continuation + THINK excluded', () => {
  const sse = [
    'event: ready',
    'data: {"request_message_id":1,"response_message_id":2}',
    '',
    'data: {"v":{"response":{"message_id":2,"fragments":[{"type":"THINK","content":"thinking "}]}}}',
    '',
    'data: {"p":"response/fragments/0/content","o":"APPEND","v":"more"}',
    '',
    'data: {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":""}]}',
    '',
    'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"Hello "}',
    '',
    'data: {"v":"world"}',
    '',
    'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"!"}',
    '',
    'data: {"p":"response/status","o":"SET","v":"FINISHED"}',
    '',
  ].join('\n');
  const out = parseDeepSeekSse(sse);
  assert.equal(out.text, 'Hello world!');
  assert.equal(out.thinking, 'thinking more');
});

test('parseDeepSeekSse: BATCH frames with relative paths and snapshot seed content', () => {
  const sse = [
    'data: {"v":{"response":{"fragments":[{"type":"RESPONSE","content":"Seed "}]}}}',
    'data: {"p":"response","o":"BATCH","v":[{"p":"fragments/-1/content","o":"APPEND","v":"grown"},{"p":"status","o":"SET","v":"WIP"}]}',
    'data: {"p":"response/fragments/0/content","o":"APPEND","v":" up"}',
  ].join('\n');
  const out = parseDeepSeekSse(sse);
  assert.equal(out.text, 'Seed grown up');
});

test('parseDeepSeekSse: tolerates garbage and non-data lines', () => {
  const sse = 'event: ping\n: comment\ndata: not-json\ndata: {"v":"A"}\ndata: {"v":"B"}\n';
  const out = parseDeepSeekSse(sse);
  assert.equal(out.text, 'AB');
});
