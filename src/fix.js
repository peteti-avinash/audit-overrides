import { existsSync, writeFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
import { baseName, edgesOf, isProject, versionsByName } from './lock.js';
import { parse, setValue, stringify } from './manifest.js';
import { usesOf, whyBroken } from './compat.js';
import { audit, manifestOf, messageOf, npm, publishedVersions, run } from './npm.js';
import { advisoriesOf, planPackage } from './plan.js';

export class UserError extends Error {}

const INSTALL = ['install', '--no-audit', '--no-fund'];

export async function fix(cwd, options = {}, say = () => {}) {
  for (const [key, flag] of [['dryRun', '--dry-run'], ['lockOnly', '--package-lock-only']]) {
    if (options.test && options[key]) throw new UserError(`--test has to install packages, so it cannot be used with ${flag}.`);
  }
  const lockName = ['npm-shrinkwrap.json', 'package-lock.json'].find(f => existsSync(join(cwd, f)));
  if (!existsSync(join(cwd, 'package.json'))) throw new UserError('There is no package.json here.');
  if (!lockName) {
    const other = { 'pnpm-lock.yaml': 'pnpm: use "pnpm audit --fix"', 'yarn.lock': 'Yarn: use the yarn-audit-fix package' };
    const found = Object.keys(other).find(f => existsSync(join(cwd, f)));
    throw new UserError(found ? `This project uses ${other[found]}.` : 'There is no package-lock.json here. Run "npm install" first.');
  }
  const npmVersion = (await npm(cwd, '--version')).stdout.trim();
  if (semver.lt(npmVersion, '8.3.0')) throw new UserError(`npm ${npmVersion} does not support overrides. npm 8.3 or newer is needed.`);

  const readLock = async () => JSON.parse(await readFile(join(cwd, lockName), 'utf8')).packages;
  const startLock = await readLock();
  if (!startLock) throw new UserError(`${lockName} is in the old npm 6 format. Run "npm install" once to update it.`);

  const projects = Object.keys(startLock).filter(p => isProject(p) && !p.startsWith('..') && existsSync(join(cwd, p, 'package.json')));
  const files = [...projects.map(p => join(p, 'package.json')), lockName];
  const snapshot = async () => new Map(await Promise.all(files.map(async f => [f, await readFile(join(cwd, f), 'utf8')])));
  const restore = async saved => { for (const [f, text] of saved) await writeFile(join(cwd, f), text); };

  const original = await snapshot();
  const hasModules = existsSync(join(cwd, 'node_modules'));
  const { test } = options;
  let modulesStale = false;

  // With --package-lock-only, npm also updates its record of what is in node_modules, although
  // nothing was installed. The next "npm install" would then skip the new versions.
  const forgetRecord = () => rm(join(cwd, 'node_modules', '.package-lock.json'), { force: true });
  const install = async () => { await forgetRecord(); return npm(cwd, ...INSTALL); };

  const runTest = async () => {
    modulesStale = true;
    const installed = await install();
    if (installed.code) return `npm install failed: ${messageOf(installed)}`;
    const result = await run(test, [], { cwd, shell: true });
    return result.code ? `"${test}" fails with it` : null;
  };

  const versions = new Map();
  const publishedOf = name => {
    if (!versions.has(name)) versions.set(name, publishedVersions(cwd, name));
    return versions.get(name);
  };

  const plan = async (report, breaking) => {
    const packages = await readLock();
    const edges = edgesOf(packages);
    const fixes = [];
    const problems = [];
    const list = [...advisoriesOf(report)];
    for (let i = 0; i < list.length; i += 6) {
      await Promise.all(list.slice(i, i + 6).map(async ([name, advisory]) => {
        const result = planPackage({ name, advisory, published: await publishedOf(name), packages, edges, breaking, canEdit: p => projects.includes(p) });
        fixes.push(...result.fixes);
        problems.push(...result.problems.map(p => ({ ...p, severity: advisory.severity })));
      }));
    }
    return { fixes, problems };
  };

  // Tries fixes on top of the current state. Returns a reason when they do not work.
  const attempt = async fixes => {
    const saved = await snapshot();
    const before = await readLock();
    const fail = async reason => { await restore(saved); return reason; };
    const changed = new Map();
    for (const { edits } of fixes) {
      for (const { file, path, value } of edits) {
        const f = join(file, 'package.json');
        if (!changed.has(f)) changed.set(f, parse(saved.get(f)));
        setValue(changed.get(f).data, path, value);
      }
    }
    for (const [f, manifest] of changed) await writeFile(join(cwd, f), stringify(manifest));
    let after = null;
    let wrong;
    for (const text of [saved.get(lockName), withoutEntries(saved.get(lockName), fixes)]) {
      await writeFile(join(cwd, lockName), text);
      const result = await npm(cwd, ...INSTALL, '--package-lock-only', '--ignore-scripts');
      if (result.code) return fail(messageOf(result));
      after = await readLock();
      wrong = fixes.map(f => notApplied(f, after)).find(Boolean);
      if (!wrong) break;
    }
    wrong ??= downgrade(before, after, fixes);
    if (wrong) return fail(wrong);
    if (test) {
      const failed = await runTest();
      if (failed) return fail(failed);
    }
    return null;
  };

  const applied = [];
  const rejected = new Map();
  const idOf = f => `${f.name} ${f.from} ${f.spec}`;

  // Tries everything together; on failure halves the list to find the ones that do not work.
  const keepWorking = async fixes => {
    if (!fixes.length) return;
    say(fixes.length > 1 ? `Trying ${fixes.length} fixes` : `Trying ${fixes[0].name} ${fixes[0].spec}`);
    const reason = await attempt(fixes);
    if (!reason) { applied.push(...fixes); return; }
    if (fixes.length === 1) { rejected.set(idOf(fixes[0]), { ...fixes[0], reason }); return; }
    const half = Math.ceil(fixes.length / 2);
    await keepWorking(fixes.slice(0, half));
    await keepWorking(fixes.slice(half));
  };

  const cannotWork = async fixed => {
    const packages = await readLock();
    const manifest = await manifestOf(cwd, fixed.name, fixed.target);
    for (const parent of fixed.parents) {
      const reason = whyBroken({ name: fixed.name, version: fixed.target, manifest, uses: await usesOf(join(cwd, parent), fixed.name) });
      if (reason) return `${parent ? packages[parent].name ?? baseName(parent) : 'your code'} ${reason}`;
    }
    return null;
  };

  const interrupted = () => {
    for (const [f, text] of original) writeFileSync(join(cwd, f), text);
    process.exit(130);
  };
  process.once('SIGINT', interrupted);
  try {
    say('Running npm audit');
    const first = await audit(cwd, options);
    let current = first;
    let afterNpm = first;
    if (first.metadata.vulnerabilities.total) {
      if (test) {
        say(`Running "${test}" before changing anything`);
        const failed = await runTest();
        if (failed) throw new UserError(`${failed.replace(' with it', '')} before any change, so it cannot show what a fix breaks.`);
      }
      say('Running npm audit fix');
      await npm(cwd, 'audit', 'fix', '--package-lock-only', '--ignore-scripts', ...(options.omitDev ? ['--omit=dev'] : []));
      if (test && await runTest()) await restore(original);
      afterNpm = current = await audit(cwd, options);

      for (const breaking of options.breaking ? [false, true] : [false]) {
        for (let round = 0; round < 10; round++) {
          let { fixes } = await plan(current, breaking);
          fixes = fixes.filter(f => !rejected.has(idOf(f)));
          for (const f of fixes.filter(f => f.breaking)) {
            const reason = await cannotWork(f);
            if (reason) rejected.set(idOf(f), { ...f, reason });
          }
          fixes = fixes.filter(f => !rejected.has(idOf(f)));
          if (!fixes.length) break;
          await keepWorking(fixes);
          current = await audit(cwd, options);
        }
      }
    }

    const left = await plan(current, false);
    const remaining = left.problems.concat(left.fixes.flatMap(f => f.from.map(version => ({ ...f, version }))))
      .map(p => {
        const tried = [...rejected.values()].find(r => r.name === p.name && r.from.includes(p.version));
        return { name: p.name, version: p.version, severity: p.severity, needsBreaking: p.needsBreaking, reason: tried ? `${tried.spec}: ${tried.reason}` : p.reason ?? 'could not be fixed' };
      });
    const final = await snapshot();
    const changedFiles = files.filter(f => final.get(f) !== original.get(f));
    const overrides = parse(final.get('package.json')).data.overrides;

    if (options.dryRun) await restore(original);
    if (!options.dryRun && ((hasModules && !options.lockOnly && changedFiles.length) || modulesStale)) {
      say('Running npm install');
      const installed = await install();
      if (installed.code) throw new Error(`npm install failed: ${messageOf(installed)}`);
    } else await forgetRecord();
    const count = report => report.metadata.vulnerabilities.total;
    return { before: count(first), afterNpm: count(afterNpm), after: count(current), applied: merge(applied), remaining: unique(remaining), changedFiles, overrides };
  } catch (error) {
    await restore(original);
    await (modulesStale ? install() : forgetRecord());
    throw error;
  } finally {
    process.removeListener('SIGINT', interrupted);
  }
}

// npm does not always look at new overrides for packages that are in the lockfile already, above all
// in workspaces. It does once the old copy and the packages asking for it are not listed there.
function withoutEntries(text, fixes) {
  const lock = parse(text);
  const gone = fixes.flatMap(f => [...f.paths, ...f.parents.filter(p => !isProject(p))]);
  for (const path of Object.keys(lock.data.packages)) {
    if (gone.some(g => path === g || path.startsWith(`${g}/`))) delete lock.data.packages[path];
  }
  delete lock.data.dependencies; // the npm 6 copy of the same list, npm writes it again when needed
  return stringify(lock);
}

function notApplied(fixed, packages) {
  const stays = Object.entries(packages).some(([path, entry]) =>
    !isProject(path) && baseName(path) === fixed.name && !entry.inBundle && fixed.from.includes(entry.version));
  return stays ? 'npm kept the old version, another override may be in the way' : null;
}

// npm sometimes solves a conflict by installing an older version of something else.
function downgrade(before, after, fixes) {
  const targeted = new Set(fixes.map(f => f.name));
  const old = versionsByName(before);
  for (const [name, now] of versionsByName(after)) {
    if (targeted.has(name) || !old.has(name)) continue;
    const lowest = semver.sort([...old.get(name)])[0];
    const lower = [...now].find(v => semver.lt(v, lowest));
    if (lower) return `it would downgrade ${name} from ${lowest} to ${lower}`;
  }
  return null;
}

// A package fixed twice (a later round moved it further) is shown once.
function merge(applied) {
  const byName = new Map();
  for (const f of applied) {
    const earlier = byName.get(f.name)?.find(e => f.from.includes(e.target) || f.from.some(v => semver.satisfies(v, e.spec)));
    if (earlier) Object.assign(earlier, { target: f.target, spec: f.spec, breaking: earlier.breaking || f.breaking });
    else byName.set(f.name, [...(byName.get(f.name) ?? []), { ...f }]);
  }
  return [...byName.values()].flat();
}

const unique = list => [...new Map(list.map(r => [`${r.name} ${r.version} ${r.reason}`, r])).values()];
