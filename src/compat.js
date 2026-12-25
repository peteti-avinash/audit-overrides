// Finds updates that cannot work, by comparing what a package offers with what its users load.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const CONDITIONS = new Set(['node', 'node-addons', 'require', 'default']);

// What require() gets from an "exports" value: { file, meant } or null.
// `meant` says that the package lists this file for require().
function forRequire(value, meant = false) {
  if (typeof value === 'string') return { file: value, meant };
  if (Array.isArray(value)) return value.map(v => forRequire(v, meant)).find(Boolean) ?? null;
  for (const [key, inner] of Object.entries(value ?? {})) {
    if (!CONDITIONS.has(key)) continue;
    const found = forRequire(inner, meant || key === 'require');
    if (found) return found;
  }
  return null;
}

function entryFor(exports, subpath) {
  const bySubpath = exports && typeof exports === 'object' && !Array.isArray(exports) &&
    Object.keys(exports).some(k => k.startsWith('.'));
  if (!bySubpath) return subpath === '.' ? exports : undefined;
  if (subpath in exports) return exports[subpath];
  const pattern = Object.keys(exports)
    .filter(k => {
      if (k.endsWith('/')) return subpath.startsWith(k);
      const [head, tail] = k.split('*');
      return tail !== undefined && subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length > head.length + tail.length;
    })
    .sort((a, b) => b.split('*')[0].length - a.split('*')[0].length)[0];
  return exports[pattern];
}

const isModule = (file, type) => file.endsWith('.mjs') || (type === 'module' && !/\.(cjs|json|node)$/.test(file));

// `uses` is a list of { subpath: '.' or './x', required: true|false }
export function whyBroken({ name, version, manifest, uses }) {
  const { exports, type } = manifest;
  for (const { subpath, required } of uses) {
    const shown = subpath === '.' ? name : name + subpath.slice(1);
    if (exports !== undefined) {
      const entry = entryFor(exports, subpath);
      if (entry === undefined || entry === null) return `loads "${shown}", which ${name} ${version} does not offer`;
      const found = forRequire(entry);
      if (required && (!found || (!found.meant && isModule(found.file, type)))) {
        return `loads "${shown}" with require(), but ${name} ${version} is an ES module`;
      }
    } else if (required && type === 'module' && !subpath.endsWith('.cjs')) {
      return `loads "${shown}" with require(), but ${name} ${version} is an ES module`;
    }
  }
  return null;
}

async function* scripts(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!['node_modules', 'test', 'tests', '__tests__', 'docs', 'example', 'examples', '.git'].includes(entry.name)) yield* scripts(join(dir, entry.name));
    } else if (/\.[cm]?js$/.test(entry.name)) yield join(dir, entry.name);
  }
}

export function usesIn(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const pattern = new RegExp(`(require\\s*\\(\\s*|\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+)(['"])${escaped}(/[^'"\\n]*)?\\2`, 'g');
  return [...source.matchAll(pattern)].map(m => ({
    subpath: m[3] ? '.' + m[3] : '.', required: m[1].startsWith('require'),
  }));
}

export async function usesOf(dir, name) {
  const found = new Map();
  for await (const file of scripts(dir)) {
    const source = await readFile(file, 'utf8');
    if (!source.includes(name)) continue;
    for (const use of usesIn(source, name)) found.set(`${use.subpath} ${use.required}`, use);
  }
  return [...found.values()];
}
