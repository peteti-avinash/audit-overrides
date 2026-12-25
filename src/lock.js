// Reads the dependency tree out of a package-lock.json (lockfileVersion 2 or 3).

const NM = 'node_modules/';

export const isProject = path => !path.includes(NM);
export const baseName = path => path.slice(path.lastIndexOf(NM) + NM.length);

function parentDir(path) {
  const at = path.lastIndexOf(NM);
  return at <= 0 ? '' : path.slice(0, at - 1);
}

// The folder a dependency of `from` is loaded from, following Node's lookup.
export function resolve(packages, from, name) {
  for (let dir = from; ; dir = parentDir(dir)) {
    const path = (dir ? dir + '/' : '') + NM + name;
    if (packages[path]) return packages[path].link ? packages[path].resolved : path;
    if (!dir) return null;
  }
}

const SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies'];

// Every "package A asks for B" pair, with the copy of B that A gets.
export function edgesOf(packages) {
  const edges = [];
  for (const [from, entry] of Object.entries(packages)) {
    if (entry.link) continue;
    for (const section of isProject(from) ? ['devDependencies', ...SECTIONS] : SECTIONS) {
      for (const [name, spec] of Object.entries(entry[section] ?? {})) {
        const to = resolve(packages, from, name);
        if (to !== null) edges.push({ from, section, name, spec, to });
      }
    }
  }
  return edges;
}

// name -> sorted list of installed versions
export function versionsByName(packages) {
  const result = new Map();
  for (const [path, entry] of Object.entries(packages)) {
    if (isProject(path) || entry.link || !entry.version) continue;
    const name = entry.name ?? baseName(path);
    result.set(name, (result.get(name) ?? new Set()).add(entry.version));
  }
  return result;
}
