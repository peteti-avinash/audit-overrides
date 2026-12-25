// Runs the program with the real npm against the small registry in registry.js.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { startRegistry } from './registry.js';
import { npm, run } from '../src/npm.js';

const cli = fileURLToPath(new URL('../bin/audit-overrides.js', import.meta.url));
let registry;
let home;

const packages = {
  // pinned asks for an exact version, so npm audit fix can do nothing
  pinned: { '1.0.0': { dependencies: { low: '1.0.0' } } },
  low: { '1.0.0': {}, '1.0.5': {}, '1.1.0': {}, '2.0.0': {}, '2.1.0': {} },
  newer: { '1.0.0': { dependencies: { low: '^2.0.0' } } },
  loose: { '1.0.0': { dependencies: { fixable: '^1.0.0' } } },
  fixable: { '1.0.0': {}, '1.0.1': {} },
  // moved: 2.x works for its user, gone: 2.x lacks a file, esm: 2.x cannot be loaded with require()
  user: { '1.0.0': { dependencies: { moved: '^1.0.0', gone: '^1.0.0', esm: '^1.0.0', behaves: '^1.0.0' }, files: {
    'index.js': 'require("moved"); require("gone/part"); require("esm"); if (require("behaves") !== "1.0.0") throw new Error("broken");',
  } } },
  moved: { '1.0.0': {}, '2.0.0': {} },
  gone: { '1.0.0': { files: { 'part.js': '' } }, '2.0.0': { exports: { '.': './index.js' } } },
  esm: { '1.0.0': {}, '2.0.0': { type: 'module', files: { 'index.js': 'export default 1' } } },
  behaves: { '1.0.0': {}, '2.0.0': {} },
  hopeless: { '1.0.0': {}, '1.0.1': {} },
  // The first fix is vulnerable to something else, which only the second audit can show
  chain: { '1.0.0': { dependencies: { deep: '1.0.0' } }, '1.0.1': { dependencies: { deep: '1.0.1' } } },
  deep: { '1.0.0': {}, '1.0.1': {}, '1.0.2': {} },
  top: { '1.0.0': { dependencies: { chain: '1.0.0' } } },
  '@scope/pinned': { '1.0.0': { dependencies: { '@scope/low': '1.0.0' } } },
  '@scope/low': { '1.0.0': {}, '1.0.5': {} },
};
// holder 1.0.1 exists, but a project that has 1.0.0 in its lockfile should keep it
packages.above = { '1.0.0': { dependencies: { holder: '^1.0.0' } } };
packages.holder = { '1.0.0': { dependencies: { low: '1.0.0' } }, '1.0.1': { dependencies: { low: '1.0.0' } } };
packages.ships = { '1.0.0': { dependencies: { low: '1.0.0' }, bundleDependencies: ['low'], files: { 'node_modules/low/package.json': '{"name":"low","version":"1.0.0"}' } } };
packages.guest = { '1.0.0': { peerDependencies: { low: '^2.0.0' } } };
packages.wide = { '1.0.0': { peerDependencies: { low: '>=1.0.0' } } };
const advisories = {
  low: [{ range: '<1.0.5' }], fixable: [{ range: '<1.0.1' }], '@scope/low': [{ range: '<1.0.5' }],
  moved: [{ range: '<2.0.0' }], gone: [{ range: '<2.0.0' }], esm: [{ range: '<2.0.0' }], behaves: [{ range: '<2.0.0' }],
  hopeless: [{ range: '*' }], chain: [{ range: '<1.0.1' }], deep: [{ range: '1.0.1' }],
};

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'audit-overrides-'));
  registry = await startRegistry(packages, advisories);
  Object.assign(process.env, {
    npm_config_registry: registry.url, npm_config_cache: join(home, 'cache'), npm_config_userconfig: join(home, 'npmrc'),
    npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false',
    npm_config_allow_remote: 'all', // npm 12 refuses dependencies given as a URL otherwise
  });
});
after(async () => {
  await registry.close();
  await rm(home, { recursive: true, force: true });
});

const read = async (dir, file) => JSON.parse(await readFile(join(dir, file), 'utf8'));

async function project(manifest, { files = {}, install = true } = {}) {
  const dir = await mkdtemp(join(home, 'project-'));
  for (const [name, content] of Object.entries({ 'package.json': JSON.stringify({ name: 'app', version: '1.0.0', ...manifest }, null, 2) + '\n', ...files })) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  if (install) {
    const result = await npm(dir, 'install');
    assert.equal(result.code, 0, result.stderr);
  }
  return dir;
}

async function fix(dir, ...args) {
  const result = await run(process.execPath, [cli, '--json', ...args], { cwd: dir });
  return { ...result, data: result.stdout.trim().startsWith('{') ? JSON.parse(result.stdout) : null };
}

const edit = async (dir, change, file = 'package.json') => writeFile(join(dir, file), JSON.stringify(Object.assign(await read(dir, file), change), null, 2) + '\n');

// A project whose only dependencies are those of the workspace "one"
const workspaces = (dependencies, root = {}) => project({ private: true, workspaces: ['one'], ...root }, {
  files: { 'one/package.json': JSON.stringify({ name: 'one', version: '1.0.0', dependencies }) },
});

async function versionsOf(dir, name) {
  const { packages: all } = await read(dir, 'package-lock.json');
  return Object.entries(all).filter(([p]) => p.endsWith(`node_modules/${name}`)).map(([, e]) => e.version).sort();
}

// npm ci refuses a lockfile that does not match package.json, which is how npm 8 to 10 show a lost override
async function assertInstallable(dir) {
  const result = await npm(dir, 'ci');
  assert.equal(result.code, 0, result.stderr);
}

test('fixes a nested package that npm audit fix leaves', async () => {
  const dir = await project({ dependencies: { pinned: '^1.0.0', loose: '^1.0.0' } });
  const { code, data } = await fix(dir);
  assert.equal(code, 0);
  assert.deepEqual([data.afterNpm > 0, data.after], [true, 0]);
  assert.deepEqual((await read(dir, 'package.json')).overrides, { low: '^1.0.5' });
  assert.equal((await read(dir, 'node_modules/low/package.json')).version, '1.1.0');
  await assertInstallable(dir);
  const again = await fix(dir);
  assert.deepEqual([again.code, again.data.changedFiles], [0, []]);
});

test('leaves the copy with another major version alone', async () => {
  const dir = await project({ dependencies: { pinned: '^1.0.0', newer: '^1.0.0' } });
  assert.equal((await fix(dir)).data.after, 0);
  assert.deepEqual((await read(dir, 'package.json')).overrides, { 'low@1': '^1.0.5' });
  const lock = await read(dir, 'package-lock.json');
  const versions = Object.entries(lock.packages).filter(([p]) => p.endsWith('/low')).map(([, e]) => e.version).sort();
  assert.deepEqual(versions, ['1.1.0', '2.1.0']);
  await assertInstallable(dir);
});

test('works with scoped packages and existing overrides', async () => {
  const dir = await project({ dependencies: { '@scope/pinned': '^1.0.0', newer: '^1.0.0' }, overrides: { newer: { low: '2.0.0' } } });
  assert.equal((await fix(dir)).data.after, 0);
  assert.deepEqual((await read(dir, 'package.json')).overrides, { newer: { low: '2.0.0' }, '@scope/low': '^1.0.5' });
  await assertInstallable(dir);
});

test('updates a pinned direct dependency in place', async () => {
  const dir = await project({ devDependencies: { low: '1.0.0' }, dependencies: { pinned: '^1.0.0' } });
  assert.equal((await fix(dir)).data.after, 0);
  const manifest = await read(dir, 'package.json');
  assert.equal(manifest.devDependencies.low, '1.0.5');
  await assertInstallable(dir);
});

test('never changes a peer range', async () => {
  const dir = await project({ devDependencies: { low: '1.0.0', wide: '1.0.0' }, peerDependencies: { low: '>=1.0.0' } });
  assert.equal((await fix(dir, '--breaking')).data.after, 0);
  const manifest = await read(dir, 'package.json');
  assert.deepEqual([manifest.devDependencies.low, manifest.peerDependencies.low], ['1.0.5', '>=1.0.0']);
  await assertInstallable(dir);

  const only = await project({ peerDependencies: { low: '1.0.0' } });
  const { code, data } = await fix(only);
  assert.deepEqual([code, data.changedFiles], [1, []]);
  assert.match(data.remaining[0].reason, /peerDependencies/);
});

test('leaves a dependency alone that is not asked for by version', async () => {
  const dir = await project({ dependencies: { low: `${registry.url}low/-/low-1.0.0.tgz` } });
  const old = await readFile(join(dir, 'package.json'), 'utf8');
  const { code, data } = await fix(dir);
  assert.equal(code, 1);
  assert.match(data.remaining[0].reason, /package.json asks for "http.*low-1\.0\.0\.tgz", not for a version/);
  assert.equal(await readFile(join(dir, 'package.json'), 'utf8'), old);
});

test('does not change a linked folder outside the project', async () => {
  const outer = await mkdtemp(join(home, 'outer-'));
  const manifest = JSON.stringify({ name: 'lib', version: '1.0.0', dependencies: { low: '1.0.0' } });
  await mkdir(join(outer, 'lib'));
  await writeFile(join(outer, 'lib', 'package.json'), manifest);
  await mkdir(join(outer, 'app'));
  await writeFile(join(outer, 'app', 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lib: 'file:../lib', pinned: '^1.0.0' } }));
  assert.equal((await npm(join(outer, 'app'), 'install')).code, 0);
  const { stderr, data } = await fix(join(outer, 'app'));
  assert.ok(data, stderr);
  assert.equal(await readFile(join(outer, 'lib', 'package.json'), 'utf8'), manifest);
  assert.match(JSON.stringify(data.remaining), /linked folder|^\[\]$/);
});

test('--test needs to install', async () => {
  const dir = await project({ dependencies: { pinned: '^1.0.0' } });
  for (const flag of ['--dry-run', '--package-lock-only']) {
    const { code, stderr } = await fix(dir, '--test', 'npm test', flag);
    assert.equal(code, 2);
    assert.match(stderr, new RegExp(`cannot be used with ${flag}`));
  }
});

test('continues when a fix brings in another vulnerable package', async () => {
  const dir = await project({ dependencies: { top: '^1.0.0' } });
  assert.equal((await fix(dir)).data.after, 0);
  assert.deepEqual((await read(dir, 'package.json')).overrides, { chain: '^1.0.1', deep: '^1.0.2' });
  await assertInstallable(dir);
});

test('reports what is left and exits with 1', async () => {
  const dir = await project({ dependencies: { hopeless: '^1.0.0', user: '^1.0.0' } });
  const { code, data } = await fix(dir);
  assert.equal(code, 1);
  assert.deepEqual(data.changedFiles, []);
  const reasons = Object.fromEntries(data.remaining.map(r => [r.name, r.reason]));
  assert.equal(reasons.hopeless, 'no fixed version exists');
  assert.equal(reasons.moved, 'needs 2.0.0, a breaking update');
});

test('--breaking keeps the updates that pass and drops the ones that cannot work', async () => {
  const dir = await project({ dependencies: { user: '^1.0.0' }, scripts: { check: 'node -e "require(\'user\')"' } });
  const { data } = await fix(dir, '--breaking', '--test', 'npm run check');
  assert.deepEqual((await read(dir, 'package.json')).overrides, { moved: '^2.0.0' });
  const reasons = Object.fromEntries(data.remaining.map(r => [r.name, r.reason]));
  assert.match(reasons.gone, /user loads "gone\/part", which gone 2.0.0 does not offer/);
  assert.match(reasons.esm, /user loads "esm" with require\(\), but esm 2.0.0 is an ES module/);
  assert.match(reasons.behaves, /"npm run check" fails with it/);
  assert.equal((await npm(dir, 'run', 'check')).code, 0);
  await assertInstallable(dir);
});

test('stops when the tests fail before any change', async () => {
  const dir = await project({ dependencies: { pinned: '^1.0.0' }, scripts: { check: 'exit 1' } });
  const old = await readFile(join(dir, 'package-lock.json'), 'utf8');
  const { code, stderr } = await fix(dir, '--test', 'npm run check');
  assert.equal(code, 2);
  assert.match(stderr, /fails before any change/);
  assert.equal(await readFile(join(dir, 'package-lock.json'), 'utf8'), old);
});

test('--dry-run changes nothing', async () => {
  const dir = await project({ dependencies: { pinned: '^1.0.0', loose: '^1.0.0' } });
  const files = ['package.json', 'package-lock.json', 'node_modules/low/package.json'];
  const contents = () => Promise.all(files.map(f => readFile(join(dir, f), 'utf8')));
  const old = await contents();
  const { data } = await fix(dir, '--dry-run');
  assert.equal(data.after, 0);
  assert.deepEqual(data.overrides, { low: '^1.0.5' });
  assert.deepEqual(await contents(), old);
});

test('writes overrides to the root of a workspace project', async () => {
  const dir = await project({ private: true, workspaces: ['packages/*'] }, {
    files: { 'packages/one/package.json': JSON.stringify({ name: 'one', version: '1.0.0', dependencies: { pinned: '^1.0.0' } }) },
  });
  const first = await fix(dir);
  assert.equal(first.data.after, 0, first.stdout);
  assert.deepEqual((await read(dir, 'package.json')).overrides, { low: '^1.0.5' });
  assert.equal((await read(dir, 'packages/one/package.json')).overrides, undefined);
  await assertInstallable(dir);
});

test('works without node_modules and does not create it', async () => {
  const dir = await project({ dependencies: { pinned: '^1.0.0' } });
  await rm(join(dir, 'node_modules'), { recursive: true });
  assert.equal((await fix(dir)).data.after, 0);
  assert.equal(existsSync(join(dir, 'node_modules')), false);
});

test('says what to use for pnpm and Yarn projects', async () => {
  const dir = await project({}, { install: false, files: { 'pnpm-lock.yaml': '' } });
  const { code, stderr } = await fix(dir);
  assert.equal(code, 2);
  assert.match(stderr, /pnpm audit --fix/);
});

test('apply: a new override reaches a workspace, and nothing else moves', async () => {
  const dir = await workspaces({ above: '1.0.0', holder: '1.0.0' });
  await edit(dir, { dependencies: { above: '1.0.0' } }, 'one/package.json');
  await edit(dir, { overrides: { low: '1.0.5' } });
  const { code, data, stderr } = await fix(dir, 'apply');
  assert.equal(code, 0, stderr);
  assert.deepEqual(data.applied, [{ name: 'low', from: ['1.0.0'], to: ['1.0.5'] }]);
  assert.deepEqual([data.other, data.changedFiles], [[], ['package-lock.json']]);
  assert.deepEqual([await versionsOf(dir, 'low'), await versionsOf(dir, 'holder')], [['1.0.5'], ['1.0.0']]);
  assert.equal((await read(dir, 'node_modules/low/package.json')).version, '1.0.5');
  await assertInstallable(dir);

  const text = await run(process.execPath, [cli, 'apply'], { cwd: dir });
  assert.deepEqual([text.code, text.stdout], [0, 'npm uses the overrides in package.json.\n']);
});

test('apply: a changed override reaches a workspace, a removed one is reported', async () => {
  const dir = await workspaces({ pinned: '1.0.0' }, { overrides: { pinned: { low: '1.0.5' } } });
  assert.deepEqual(await versionsOf(dir, 'low'), ['1.0.5']);
  await edit(dir, { overrides: { pinned: { low: '1.1.0' } } });
  assert.equal((await fix(dir, 'apply')).code, 0);
  assert.deepEqual(await versionsOf(dir, 'low'), ['1.1.0']);
  await edit(dir, { overrides: undefined });
  const { code, stdout } = await run(process.execPath, [cli, 'apply'], { cwd: dir });
  assert.equal(code, 0);
  assert.match(stdout, /low {2}1\.1\.0 {2}used by node_modules\/pinned\n.*npm update low\n/);
  assert.equal((await npm(dir, 'update', 'low')).code, 0);
  assert.deepEqual(await versionsOf(dir, 'low'), ['1.0.0']);
});

test('apply: replaces a copy that npm update leaves in place', async () => {
  const dir = await workspaces({ pinned: '1.0.0' }, { overrides: { low: '1.1.0' } });
  const lock = await read(dir, 'package-lock.json');
  lock.packages['node_modules/pinned/node_modules/low'] = lock.packages['node_modules/low'];
  delete lock.packages['node_modules/low'];
  await writeFile(join(dir, 'package-lock.json'), JSON.stringify(lock));
  await edit(dir, { overrides: { low: '1.0.5' } });
  const { code, data, stderr } = await fix(dir, 'apply');
  assert.equal(code, 0, stderr);
  assert.deepEqual([data.applied[0].from, await versionsOf(dir, 'low')], [['1.1.0'], ['1.0.5']]);
  await assertInstallable(dir);
});

test('apply --dry-run changes nothing and exits with 1 when there is something to do', async () => {
  const dir = await workspaces({ pinned: '1.0.0' });
  await edit(dir, { overrides: { low: '1.0.5' } });
  const files = ['package.json', 'package-lock.json', 'node_modules/low/package.json'];
  const contents = () => Promise.all(files.map(f => readFile(join(dir, f), 'utf8')));
  const old = await contents();
  const { code, data } = await fix(dir, 'apply', '--dry-run');
  assert.deepEqual([code, data.applied.length], [1, 1]);
  assert.deepEqual(await contents(), old);
  assert.equal((await fix(dir, 'apply')).code, 0);
  assert.equal((await fix(dir, 'apply', '--dry-run')).code, 0);
});

test('apply --package-lock-only leaves node_modules to the next npm install', async () => {
  const dir = await workspaces({ pinned: '1.0.0' });
  await edit(dir, { overrides: { low: '1.0.5' } });
  assert.equal((await fix(dir, 'apply', '--package-lock-only')).code, 0);
  assert.deepEqual([await versionsOf(dir, 'low'), (await read(dir, 'node_modules/low/package.json')).version], [['1.0.5'], '1.0.0']);
  assert.equal((await npm(dir, 'install')).code, 0);
  assert.equal((await read(dir, 'node_modules/low/package.json')).version, '1.0.5');
});

test('apply: repairs node_modules when only the lockfile was updated', async () => {
  const dir = await project({ dependencies: { pinned: '1.0.0' } });
  await edit(dir, { overrides: { low: '1.0.5' } });
  await npm(dir, 'install', '--package-lock-only');
  await npm(dir, 'install');
  const dry = await fix(dir, 'apply', '--dry-run');
  assert.deepEqual([dry.code, dry.data.modules], [1, [{ name: 'low', installed: '1.0.0', locked: '1.0.5' }]]);
  const { code, data } = await fix(dir, 'apply');
  assert.deepEqual([code, data.applied, data.changedFiles], [0, [], []]);
  assert.equal((await read(dir, 'node_modules/low/package.json')).version, '1.0.5');
});

test('apply: explains the rules that npm cannot use', async () => {
  const old = semver.lt((await npm(home, '--version')).stdout.trim(), '11.2.0');
  const key = await project({ dependencies: { pinned: '1.0.0' } });
  await edit(key, { overrides: { 'low@<1.0.5': '1.0.5' } });
  const first = await fix(key, 'apply');
  assert.equal(first.code, old ? 1 : 0);
  if (old) assert.match(first.data.problems[0].reason, /forgets it, because <1\.0\.5 does not include 1\.0\.5\. Write "low@1"/);
  else assert.deepEqual(await versionsOf(key, 'low'), ['1.0.5']);

  const own = await workspaces({ low: '^1.0.0' });
  await edit(own, { overrides: { low: '1.0.5' } });
  const second = await fix(own, 'apply');
  assert.equal(second.code, old ? 1 : 0);
  if (old) assert.match(second.data.problems[0].reason, /does not use it for one\/package\.json/);

  const ships = await project({ dependencies: { ships: '1.0.0' }, overrides: { low: '1.0.5', absent: '1.0.0' } });
  const third = await fix(ships, 'apply');
  assert.deepEqual([third.code, third.data.unused], [1, ['absent']]);
  assert.match(third.data.problems[0].reason, /1\.0\.0 is shipped inside ships 1\.0\.0/);

  const inner = await workspaces({ pinned: '1.0.0' });
  await edit(inner, { overrides: { low: '1.0.5' } }, 'one/package.json');
  const fourth = await fix(inner, 'apply');
  assert.equal(fourth.code, 1);
  assert.match(fourth.data.problems[0].rule, /one\/package\.json/);
});

test('apply: leaves peer dependencies alone that do not fit', async () => {
  const dir = await project({ dependencies: { pinned: '1.0.0', low: '1.0.0', guest: '1.0.0' } }, { install: false });
  assert.equal((await npm(dir, 'install', '--legacy-peer-deps')).code, 0);
  const old = await readFile(join(dir, 'package-lock.json'), 'utf8');
  const { code, stderr } = await fix(dir, 'apply');
  assert.equal(code, 0, stderr);
  assert.equal(await readFile(join(dir, 'package-lock.json'), 'utf8'), old);
});

test('apply: shows what npm refuses and keeps the files', async () => {
  const dir = await project({ dependencies: { pinned: '1.0.0', low: '1.0.0' } });
  await edit(dir, { overrides: { low: '1.0.5' } });
  const old = await readFile(join(dir, 'package-lock.json'), 'utf8');
  const conflict = await fix(dir, 'apply');
  assert.equal(conflict.code, 2);
  assert.match(conflict.stderr, /conflicts with direct dependency/);
  await edit(dir, { overrides: { pinned: { low: '7.0.0' } } });
  const missing = await fix(dir, 'apply');
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /low@7\.0\.0/);
  assert.equal(await readFile(join(dir, 'package-lock.json'), 'utf8'), old);

  for (const args of [['apply', '--breaking'], ['apply', '--test', 'npm test'], ['aply']]) {
    assert.equal((await fix(dir, ...args)).code, 2);
  }
});
