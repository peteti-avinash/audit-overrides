import test from 'node:test';
import assert from 'node:assert/strict';
import { line, pickTarget, planPackage } from '../src/plan.js';
import { edgesOf, resolve } from '../src/lock.js';
import { parse, setValue, stringify } from '../src/manifest.js';
import { usesIn, whyBroken } from '../src/compat.js';

test('line: the part of a version that must not change', () => {
  assert.equal(line('4.17.1'), '4');
  assert.equal(line('0.7.4'), '0.7');
  assert.equal(line('0.0.3'), '0.0.3');
});

test('pickTarget takes the smallest step without a known vulnerability', () => {
  const published = ['1.0.0', '1.1.0', '1.2.0', '1.3.0-beta.1', '2.0.0', '2.1.0'];
  assert.deepEqual(pickTarget('1.0.0', published, ['<1.1.0']), { version: '1.1.0', spec: '^1.1.0', breaking: false });
  assert.equal(pickTarget('1.0.0', published, ['<2.1.0']), null);
  assert.deepEqual(pickTarget('1.0.0', published, ['<2.1.0'], { breaking: true }), { version: '2.1.0', spec: '^2.1.0', breaking: true });
  assert.equal(pickTarget('1.0.0', published, ['*'], { breaking: true }), null);
});

test('pickTarget looks past a hole: ^1.1.0 would allow the vulnerable 1.2.0', () => {
  const published = ['1.0.0', '1.1.0', '1.2.0', '1.3.0'];
  assert.equal(pickTarget('1.0.0', published, ['<1.1.0', '1.2.0']).spec, '^1.3.0');
});

test('pickTarget pins an exact version when the newest release is vulnerable', () => {
  assert.equal(pickTarget('1.0.0', ['1.0.0', '1.1.0', '1.2.0'], ['1.0.0', '1.2.0']).spec, '1.1.0');
});

test('a 0.x minor update counts as breaking', () => {
  assert.equal(pickTarget('0.7.4', ['0.7.4', '0.8.3'], ['<0.8.3']), null);
  assert.equal(pickTarget('0.7.4', ['0.7.4', '0.8.3'], ['<0.8.3'], { breaking: true }).breaking, true);
});

const tree = {
  '': { dependencies: { a: '^1.0.0', b: '^1.0.0' } },
  'node_modules/a': { version: '1.0.0', dependencies: { x: '~1.0.0' } },
  'node_modules/b': { version: '1.0.0', dependencies: { x: '^2.0.0' } },
  'node_modules/x': { version: '1.0.0' },
  'node_modules/b/node_modules/x': { version: '2.5.0' },
};
const planX = (packages, ranges, published, breaking = false) => planPackage({
  name: 'x', advisory: { severity: 'high', ranges }, published, packages, edges: edgesOf(packages), breaking,
});
const paths = result => result.fixes.flatMap(f => f.edits.map(e => [e.file, ...e.path, e.value].join(' ')));

test('resolve finds the copy that a package loads', () => {
  assert.equal(resolve(tree, 'node_modules/b', 'x'), 'node_modules/b/node_modules/x');
  assert.equal(resolve(tree, 'node_modules/a', 'x'), 'node_modules/x');
  assert.equal(resolve(tree, 'node_modules/a', 'nope'), null);
});

test('a plain key is used when every copy can take the new version', () => {
  const one = { ...tree, 'node_modules/b': { version: '1.0.0' } };
  delete one['node_modules/b/node_modules/x'];
  assert.deepEqual(paths(planX(one, ['<1.0.5'], ['1.0.0', '1.0.5'])), [' overrides x ^1.0.5']);
});

test('the key covers its own value, because npm 8 to 10 ignore it otherwise', () => {
  assert.deepEqual(paths(planX(tree, ['<1.0.5'], ['1.0.0', '1.0.5', '2.5.0'])), [' overrides x@1 ^1.0.5']);
});

test('a breaking update goes under the parent when another major is installed too', () => {
  assert.deepEqual(paths(planX(tree, ['<2.0.0'], ['1.0.0', '3.0.0'], true)), [' overrides a x ^3.0.0']);
});

test('a direct dependency is updated itself, npm does not allow an override for it', () => {
  const direct = { '': { devDependencies: { x: '1.0.0' } }, 'node_modules/x': { version: '1.0.0' } };
  assert.deepEqual(paths(planX(direct, ['<1.0.5'], ['1.0.0', '1.0.5'])), [' devDependencies x 1.0.5']);
  direct[''].devDependencies.x = '~1.0.0';
  assert.deepEqual(paths(planX(direct, ['<1.0.5'], ['1.0.0', '1.0.5'])), [' devDependencies x ^1.0.5']);
});

test('what cannot be fixed is reported with the reason', () => {
  assert.equal(planX(tree, ['<3.0.0'], ['1.0.0', '2.5.0', '3.0.0']).problems[0].reason, 'needs 3.0.0, a breaking update');
  assert.equal(planX(tree, ['*'], ['1.0.0', '2.5.0']).problems[0].reason, 'no fixed version exists');
  const bundled = { 'node_modules/a': { version: '1.2.0' }, 'node_modules/a/node_modules/x': { version: '1.0.0', inBundle: true } };
  assert.match(planX(bundled, ['<1.0.5'], ['1.0.0', '1.0.5']).problems[0].reason, /shipped inside a 1\.2\.0/);
});

test('package.json keeps its formatting', () => {
  for (const text of ['{\n\t"name": "a"\n}\n', '{\r\n    "name": "a"\r\n}\r\n', '{\n  "name": "a"\n}']) {
    assert.equal(stringify(parse(text)), text);
  }
});

test('existing overrides are merged', () => {
  const data = { overrides: { a: '1.0.0', b: { c: '1.0.0' } } };
  setValue(data, ['overrides', 'a', 'x'], '^2.0.0');
  setValue(data, ['overrides', 'b'], '^3.0.0');
  assert.deepEqual(data.overrides, { a: { '.': '1.0.0', x: '^2.0.0' }, b: { c: '1.0.0', '.': '^3.0.0' } });
});

test('usesIn finds how a package is loaded', () => {
  const source = `var a = require('uuid/v4'), b = require("uuid"); import x from 'uuid-other'; import('uuid/dist/x.js')`;
  assert.deepEqual(usesIn(source, 'uuid'), [
    { subpath: './v4', required: true }, { subpath: '.', required: true }, { subpath: './dist/x.js', required: false },
  ]);
});

test('whyBroken sees removed files and ES modules', () => {
  const check = (manifest, uses) => whyBroken({ name: 'uuid', version: '11.1.1', manifest, uses });
  const uuid = { exports: { '.': { node: { import: './i.js', require: './c.cjs' } }, './package.json': './package.json' } };
  assert.match(check(uuid, [{ subpath: './v4', required: true }]), /loads "uuid\/v4", which uuid 11.1.1 does not offer/);
  assert.equal(check(uuid, [{ subpath: '.', required: true }]), null);
  assert.match(check({ type: 'module' }, [{ subpath: '.', required: true }]), /is an ES module/);
  // As in uuid 11: an ES module package that also has files for require()
  assert.equal(check({ type: 'module', exports: { '.': { import: './i.js', require: './cjs/i.js' } } }, [{ subpath: '.', required: true }]), null);
  assert.match(check({ type: 'module', exports: './index.js' }, [{ subpath: '.', required: true }]), /is an ES module/);
  assert.equal(check({ type: 'module', exports: './index.js' }, [{ subpath: '.', required: false }]), null);
  assert.equal(check({ exports: { './lib/*': './lib/*.js' } }, [{ subpath: './lib/a', required: true }]), null);
});
