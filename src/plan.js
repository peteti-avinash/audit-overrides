// Decides which version each vulnerable package should move to, and how to write that down.
import semver from 'semver';
import { baseName, isProject } from './lock.js';

const ANY = { includePrerelease: true };

export const isVulnerable = (version, ranges) => ranges.some(r => semver.satisfies(version, r, ANY));

// The part of a version that has to stay the same for an update to count as compatible:
// 4.17.1 -> "4", 0.7.4 -> "0.7", 0.0.3 -> "0.0.3"
export function line(version) {
  const { major, minor, patch } = semver.parse(version);
  if (major) return `${major}`;
  return minor ? `0.${minor}` : `0.0.${patch}`;
}

// The smallest step to a version without a known vulnerability.
// Returns { version, spec, breaking }, or null when there is none.
export function pickTarget(current, published, ranges, { breaking = false } = {}) {
  const lines = new Map();
  for (const v of semver.sort(published.filter(v => semver.valid(v)))) {
    if (semver.lt(v, current) || (semver.prerelease(v) && !semver.prerelease(current))) continue;
    lines.set(line(v), [...(lines.get(line(v)) ?? []), v]);
  }
  for (const [name, versions] of lines) {
    const crosses = name !== line(current);
    if (crosses && !breaking) continue;
    const safe = versions.filter(v => !isVulnerable(v, ranges));
    if (!safe.length) continue;
    const lastBad = versions.findLastIndex(v => isVulnerable(v, ranges));
    const version = versions[lastBad + 1];
    // The newest release is vulnerable but an older one is not: pin that one.
    if (!version) return { version: safe.at(-1), spec: safe.at(-1), breaking: crosses };
    return { version, spec: `^${version}`, breaking: crosses };
  }
  return null;
}

// Vulnerable packages from `npm audit --json`: name -> { severity, ranges, urls }
export function advisoriesOf(audit) {
  const found = new Map();
  for (const vuln of Object.values(audit.vulnerabilities ?? {})) {
    const own = vuln.via.filter(v => typeof v === 'object');
    if (!own.length) continue;
    found.set(vuln.name, {
      severity: vuln.severity,
      ranges: [...new Set(own.map(v => v.range))],
      titles: [...new Set(own.map(v => v.title))],
      urls: [...new Set(own.map(v => v.url))],
    });
  }
  return found;
}

// The package whose download contains this one
export function bundlerOf(path, packages) {
  let at = path;
  while (packages[at]?.inBundle && at.lastIndexOf('/node_modules/') > 0) at = at.slice(0, at.lastIndexOf('/node_modules/'));
  return `${packages[at]?.name ?? baseName(at)} ${packages[at]?.version ?? ''}`.trim();
}

export const touches = (spec, range) => {
  try {
    return semver.intersects(spec, range, ANY);
  } catch {
    return true; // tags, git and file specs: npm applies the override to all of them
  }
};

// Turns one vulnerable package into fixes. A fix is
//   { name, from: [versions], target, breaking, parents, edits }
// and an edit is { file, path: [keys], value } on a package.json. `canEdit` tells
// whether the package.json in a folder belongs to this project.
export function planPackage({ name, advisory, published, packages, edges, breaking, canEdit = () => true }) {
  // A package can be in devDependencies and in peerDependencies. The peer range is meant for
  // others, so it is never changed, and npm installs what devDependencies says.
  const asking = edges.filter(e => e.name === name).filter((e, _, all) => !(
    e.section === 'peerDependencies' && isProject(e.from) && all.some(o => o !== e && o.from === e.from)));
  const obstacle = path => {
    for (const e of asking.filter(e => e.to === path)) {
      const user = isProject(e.from) ? 'package.json' : packages[e.from].name ?? baseName(e.from);
      if (semver.validRange(e.spec) === null) return `${user} asks for "${e.spec}", not for a version`;
      if (!isProject(e.from)) continue;
      if (!canEdit(e.from)) return `used by the linked folder ${e.from}, which is not part of this project`;
      if (e.section === 'peerDependencies') return 'listed in your peerDependencies, change that range yourself';
    }
    return null;
  };
  const fixes = [];
  const problems = [];
  const nodes = Object.keys(packages).filter(p =>
    !isProject(p) && (packages[p].name ?? baseName(p)) === name && !packages[p].link && packages[p].version);
  const targets = new Map();
  for (const path of nodes) {
    const { version, inBundle } = packages[path];
    if (!isVulnerable(version, advisory.ranges)) continue;
    const problem = reason => problems.push({ name, version, path, reason });
    if (baseName(path) !== name) { problem(`installed under another name (${baseName(path)})`); continue; }
    if (inBundle) { problem(`shipped inside ${bundlerOf(path, packages)}, only an update of that can fix it`); continue; }
    const reason = obstacle(path);
    if (reason) { problem(reason); continue; }
    const target = pickTarget(version, published, advisory.ranges, { breaking });
    if (!target) {
      const major = !breaking && pickTarget(version, published, advisory.ranges, { breaking: true });
      problem(major ? `needs ${major.version}, a breaking update` : 'no fixed version exists');
      if (major) problems.at(-1).needsBreaking = major.version;
      continue;
    }
    const group = targets.get(target.spec) ?? { target, paths: new Set(), from: new Set() };
    group.paths.add(path);
    group.from.add(version);
    targets.set(target.spec, group);
  }

  for (const { target, paths, from } of targets.values()) {
    const wanted = asking.filter(e => paths.has(e.to));
    const direct = wanted.filter(e => isProject(e.from));
    // An exact version stays exact. npm wants an override to say the same as the dependency.
    if (direct.some(e => semver.valid(e.spec))) target.spec = target.version;
    const nested = wanted.filter(e => !isProject(e.from));
    const edits = direct.map(e => ({
      file: e.from, path: [e.section, name], value: target.spec,
    }));
    if (nested.length) {
      edits.push(...chooseKeys({ name, target, wanted, nested, asking, packages }).map(path => ({
        file: '', path: ['overrides', ...path], value: target.spec,
      })));
    }
    fixes.push({
      name,
      severity: advisory.severity,
      from: [...from],
      target: target.version,
      spec: target.spec,
      breaking: target.breaking,
      paths: [...paths],
      parents: [...new Set(wanted.map(e => e.from))],
      edits,
    });
  }
  return { fixes, problems };
}

// npm 8 to 10 forget an override whose key does not cover its own value, such as
// "qs@<6.16.0": "^6.16.0", so only keys that cover the new version are used.
function chooseKeys({ name, target, wanted, nested, asking, packages }) {
  const wantedSet = new Set(wanted);
  const fits = edge => wantedSet.has(edge) ||
    (semver.satisfies(packages[edge.to]?.version, target.spec) && !(isProject(edge.from) && edge.spec !== target.spec));
  if (asking.every(fits)) return [[name]];

  if (!target.breaking) {
    const own = line(target.version);
    const hit = asking.filter(e => touches(e.spec, own));
    if (hit.every(fits) && wanted.every(e => hit.includes(e))) return [[`${name}@${own}`]];
  }

  const keys = new Map();
  for (const { from } of nested) {
    const parent = packages[from].name ?? baseName(from);
    const others = Object.keys(packages).some(p => !isProject(p) && !packages[p].link &&
      (packages[p].name ?? baseName(p)) === parent && packages[p].version !== packages[from].version);
    const key = others ? `${parent}@${packages[from].version}` : parent;
    keys.set(key, [key, name]);
  }
  return [...keys.values()];
}
