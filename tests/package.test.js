const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const payloads = fs.readdirSync(ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name.endsWith('.crosspoint-plugin'))
  .map((d) => d.name);
const PAYLOAD = path.join(ROOT, payloads[0] || 'missing.crosspoint-plugin');
const manifest = JSON.parse(fs.readFileSync(path.join(PAYLOAD, 'manifest.json'), 'utf8'));

test('exactly one direct-child payload folder, named after manifest.name', () => {
  assert.strictEqual(payloads.length, 1, 'payload folders: ' + payloads.join(', '));
  assert.strictEqual(payloads[0], manifest.name + '.crosspoint-plugin');
});

test('plugin id is a safe lowercase id, short enough for firmware events', () => {
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(Buffer.byteLength(manifest.name) <= 23, 'the firmware sends events only to folders of 23 bytes or fewer');
});

test('manifest has the metadata Plugin Hub shows', () => {
  for (const key of ['title', 'description', 'author']) {
    assert.ok(typeof manifest[key] === 'string' && manifest[key].trim(), 'manifest.' + key);
  }
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test('one version everywhere: manifest.json, plugin.js VERSION, package.json', () => {
  const js = fs.readFileSync(path.join(PAYLOAD, 'plugin.js'), 'utf8');
  assert.strictEqual(js.match(/var VERSION = '([^']+)'/)[1], manifest.version);
  assert.strictEqual(require('../package.json').version, manifest.version);
});

test('files lists exactly the payload files, with safe relative paths', () => {
  const files = manifest.files;
  assert.ok(Array.isArray(files) && files.length);
  assert.strictEqual(new Set(files).size, files.length, 'duplicate entries');
  for (const f of files) {
    assert.ok(!f.startsWith('/') && !f.includes('\\') && !f.split('/').includes('..'), 'unsafe path ' + f);
    assert.ok(!f.startsWith(manifest.name + '.crosspoint-plugin/'), 'prefixed path ' + f);
  }
  assert.ok(files.includes('manifest.json'));
  assert.ok(files.includes('plugin.js') || files.includes('device.json'));
  const onDisk = [];
  (function walk(dir, rel) {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) walk(path.join(dir, d.name), r);
      else onDisk.push(r);
    }
  })(PAYLOAD, '');
  assert.deepStrictEqual(onDisk.sort(), [...files].sort(), 'payload folder and manifest.files differ');
});

test('no user data in the payload', () => {
  for (const f of ['config.json', 'state.json']) {
    assert.ok(!fs.existsSync(path.join(PAYLOAD, f)), f + ' must never ship');
  }
});

test('payload README is plain text the reader can show (at most 16 KB)', () => {
  const readme = fs.readFileSync(path.join(PAYLOAD, 'README.md'));
  assert.ok(readme.length <= 16 * 1024, 'README.md is ' + readme.length + ' bytes');
  assert.doesNotMatch(readme.toString('utf8'), /^#/m, 'no Markdown headings: the reader shows raw text');
});

test('release tag is exactly the manifest version (no leading v)', { skip: !process.env.RELEASE_TAG && 'set RELEASE_TAG to check' }, () => {
  assert.strictEqual(process.env.RELEASE_TAG, manifest.version);
});
