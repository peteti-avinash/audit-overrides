// Makes npm use the overrides that are in package.json already.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
import { baseName, edgesOf, isProject, resolve, versionsByName } from './lock.js';
import { parse, stringify } from './manifest.js';
import { messageOf, npm } from './npm.js';
import { bundlerOf, line, touches } from './plan.js';
import { openProject, updateLock, UserError, withoutEntries } from './project.js';

const ROOT = 'the root project'; // what "npm ls" calls it
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

export async function apply(cwd, options = {}, say = () => {}) {
  const project = await openProject(cwd);
  const { lockName, npmVersion, original, files, readLock, restore, snapshot, forgetRecord, install, guarded } = project;
  const manifests = new Map(project.projects.map(p => [p, parse(original.get(join(p, 'package.json'))).data]));
  const rules = rulesOf(manifests.get('').overrides);
  const start = await readLock();

  const update = async packages => {
    const result = await updateLock(cwd, [...new Set(packages.map(w => w.name))]);
    if (result.code) throw new Error(`npm update failed: ${messageOf(result)}`);
    return check(cwd, await readLock());
  };
  const repair = async left => {
    const first = await update(left);
    const stuck = first.wrong.filter(w => left.some(l => l.name === w.name && l.version === w.version));
    if (!stuck.length) return first;
    // npm can put the right version where the package does not find it, because of the wrong copy
    // that is still nearer. This cannot happen once the wrong copy is at the top.
    const saved = await readFile(join(cwd, lockName), 'utf8');
    await writeFile(join(cwd, lockName), atTop(saved, stuck));
    const second = await update(stuck).catch(() => null);
    if (second && !second.missing.some(m => !first.missing.includes(m))) return second;
    await writeFile(join(cwd, lockName), saved);
    return first;
  };

  return guarded(async () => {
    try {
      say('Checking the lockfile');
      const first = await check(cwd, start);
      const found = [...first.wrong];
      for (let left = first.wrong, round = 0; left.length && round < 5; round++) {
        say(`Updating ${left.length === 1 ? left[0].name : `${left.length} packages`}`);
        // A version that is new in the lockfile can bring packages that have an override as well
        const next = (await repair(left)).wrong;
        if (sameList(next, left)) break;
        found.push(...next);
        left = next;
      }
      const end = await readLock();
      const { applied, other } = compare(start, end, found);
      const changed = applied.length || other.length;
      if (!changed) await restore(original); // npm may have written the same packages in another order
      const names = new Set([...rules.map(r => r.name), ...applied.map(a => a.name), ...other.map(o => o.name)]);
      const { wrong: kept, leftover } = changed ? await check(cwd, end) : first;
      const problems = [
        ...ignored(manifests, rules, npmVersion),
        ...kept.map(w => ({ rule: w.name, reason: `npm keeps ${w.version} for ${w.from.join(', ')}` })),
        ...missed(rules.filter(r => !kept.some(w => w.name === r.name)), end, npmVersion),
      ];

      let modules = project.hasModules && !options.lockOnly ? await outdated(cwd, options.dryRun ? start : end, names) : [];
      if (options.dryRun) {
        await restore(original);
        await forgetRecord();
      } else if (project.hasModules && !options.lockOnly && (changed || modules.length)) {
        say('Running npm install');
        const installed = await install();
        if (installed.code) throw new Error(`npm install failed: ${messageOf(installed)}`);
        for (const { name, installed: version } of await outdated(cwd, await readLock(), names)) {
          problems.push({ rule: name, reason: `node_modules still has ${version}` });
        }
      } else if (changed) await forgetRecord();
      if (changed) modules = []; // the list of changes says it already

      const final = await snapshot();
      return {
        ok: !problems.length && !(options.dryRun && (changed || modules.length)),
        rules: rules.length,
        applied, other, modules, problems: unique(problems),
        leftover: leftover.map(({ name, version, from }) => ({ name, version, from })),
        unused: rules.filter(r => !versionsByName(end).has(r.name) && !(r.name in end)).map(r => r.key),
        changedFiles: files.filter(f => final.get(f) !== original.get(f)),
      };
    } catch (error) {
      await restore(original);
      await forgetRecord();
      throw error;
    }
  });
}

// { "a": { ".": "1", "b@2": "3" } } -> a: 1, b@2: 3 below a
export function rulesOf(overrides, below = []) {
  return Object.entries(overrides ?? {}).flatMap(([key, value]) => {
    if (key === '.') return [];
    const at = key.lastIndexOf('@');
    const [name, range] = at > 0 ? [key.slice(0, at), key.slice(at + 1)] : [key, ''];
    const target = typeof value === 'string' ? value : value?.['.'];
    const own = target === undefined ? [] : [{ key, name, range, target, below }];
    return typeof value === 'string' ? own : [...own, ...rulesOf(value, [...below, key])];
  });
}

// Asks npm which packages in the lockfile are not what the packages above them want. "npm ls" shows
// the version after overrides, so when that is not what the package itself asks for, an override is
// not applied. Otherwise the version is a leftover, for example of an override that was removed.
async function check(cwd, packages) {
  const result = await npm(cwd, 'ls', '--all', '--package-lock-only', '--json');
  let tree;
  try { tree = JSON.parse(result.stdout); } catch { /* handled below */ }
  if (!tree || (tree.error && tree.error.code !== 'ELSPROBLEMS')) throw new UserError(messageOf(result));
  const wrong = new Map();
  const leftover = new Map();
  const missing = new Set();
  const visit = (node, parent) => {
    for (const [name, child] of Object.entries(node.dependencies ?? {})) {
      if (child.missing) missing.add(`${parent} ${name} ${child.required}`);
      for (const [, wants, from] of (child.invalid || '').matchAll(/"([^"]*)" from (.+?)(?=, "|$)/g)) {
        const user = from === ROOT ? '' : from;
        const section = SECTIONS.find(s => packages[user]?.[s]?.[name] !== undefined);
        const path = section && resolve(packages, user, name);
        if (!path || isProject(path) || !child.version) continue;
        const overridden = packages[user][section][name] !== wants;
        // A peer dependency that does not fit is not about overrides: --legacy-peer-deps leaves those
        if (!overridden && section === 'peerDependencies') continue;
        const list = overridden ? wrong : leftover;
        const key = `${name} ${child.version}`;
        const item = list.get(key) ?? { name, version: child.version, from: [], paths: [] };
        if (!item.from.includes(from)) item.from.push(from);
        if (!item.paths.includes(path)) item.paths.push(path);
        list.set(key, item);
      }
      visit(child, name);
    }
  };
  visit(tree, '');
  return { wrong: [...wrong.values()], leftover: [...leftover.values()], missing: [...missing] };
}

function atTop(text, packages) {
  const { data: { packages: old } } = parse(text);
  const lock = parse(withoutEntries(text, packages.flatMap(w => w.paths)));
  for (const { name, paths } of packages) lock.data.packages[`node_modules/${name}`] ??= old[paths[0]];
  return stringify(lock);
}

const idsOf = list => list.map(w => `${w.name} ${w.version} ${w.from}`).sort().join();
const sameList = (a, b) => idsOf(a) === idsOf(b);

// What changed in the lockfile, split into what the overrides ask for and the rest
function compare(start, end, wrong) {
  const old = versionsByName(start);
  const now = versionsByName(end);
  const applied = [];
  const other = [];
  for (const name of [...new Set([...old.keys(), ...now.keys()])].sort()) {
    const from = [...old.get(name) ?? []].filter(v => !now.get(name)?.has(v));
    const to = [...now.get(name) ?? []].filter(v => !old.get(name)?.has(v));
    if (!from.length && !to.length) continue;
    const mine = wrong.filter(w => w.name === name).map(w => w.version);
    if (mine.length) applied.push({ name, from: from.length ? from : [...new Set(mine)], to: to.length ? to : [...now.get(name) ?? []] });
    else other.push({ name, from, to });
  }
  return { applied, other };
}

// Rules that npm never looks at, or forgets
function ignored(manifests, rules, npmVersion) {
  const problems = [];
  for (const [path, manifest] of manifests) {
    if (path && manifest.overrides) problems.push({ rule: `"overrides" in ${path}/package.json`, reason: 'npm only reads the overrides in the root package.json' });
  }
  const { resolutions, overrides } = manifests.get('');
  if (resolutions && !overrides) problems.push({ rule: '"resolutions"', reason: 'only Yarn reads these, npm needs "overrides"' });
  if (semver.gte(npmVersion, '11.2.0')) return problems;
  for (const rule of rules) {
    if (!lost(rule)) continue;
    const better = `${rule.name}@${line(semver.minVersion(rule.target).version)}`;
    problems.push({ rule: rule.key, reason: `npm ${npmVersion} forgets it, because ${rule.range} does not include ${rule.target}. Write "${better}", or use npm 11.2 or newer` });
  }
  return problems;
}

const lost = ({ range, target }) => Boolean(range) && semver.validRange(range) !== null && semver.validRange(target) !== null && !touches(target, range);

// Copies that a plain rule should have changed, but that "npm ls" does not complain about
function missed(rules, packages, npmVersion) {
  const problems = [];
  for (const { key, name, range, target, below } of rules) {
    if (below.length || semver.validRange(target) === null || rules.filter(r => r.name === name).length > 1) continue;
    if (lost({ range, target }) && semver.lt(npmVersion, '11.2.0')) continue; // reported by ignored()
    for (const { from, section, spec, to } of edgesOf(packages).filter(e => e.name === name && e.from && e.section !== 'peerDependencies')) {
      const { version, inBundle } = packages[to];
      if (isProject(to) || semver.validRange(spec) === null || (range && !touches(spec, range))) continue;
      if (semver.satisfies(version, target, { includePrerelease: true })) continue;
      if (inBundle) problems.push({ rule: key, reason: `${version} is shipped inside ${bundlerOf(to, packages)}, npm cannot replace it` });
      else if (isProject(from) && semver.lt(npmVersion, '11.0.0')) problems.push({ rule: key, reason: `npm ${npmVersion} does not use it for ${from}/package.json, which asks for ${name} itself. Change "${section}" there, or use npm 11` });
    }
  }
  return problems;
}

// Packages whose folder has another version than the lockfile says
async function outdated(cwd, packages, names) {
  const found = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (isProject(path) || entry.link || !entry.version || !names.has(baseName(path))) continue;
    try {
      const { version } = JSON.parse(await readFile(join(cwd, path, 'package.json'), 'utf8'));
      if (version !== entry.version) found.push({ name: baseName(path), installed: version, locked: entry.version });
    } catch { /* not installed, for example because it is for another system */ }
  }
  return found;
}

const unique = list => [...new Map(list.map(p => [`${p.rule} ${p.reason}`, p])).values()];
