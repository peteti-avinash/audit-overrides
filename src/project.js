// What every command needs: the files of an npm project, and a way to put them back.
import { existsSync, writeFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
import { isProject } from './lock.js';
import { parse, stringify } from './manifest.js';
import { npm } from './npm.js';

export class UserError extends Error {}

export async function openProject(cwd) {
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
  const lock = await readLock();
  if (!lock) throw new UserError(`${lockName} is in the old npm 6 format. Run "npm install" once to update it.`);

  const projects = Object.keys(lock).filter(p => isProject(p) && !p.startsWith('..') && existsSync(join(cwd, p, 'package.json')));
  const files = [...projects.map(p => join(p, 'package.json')), lockName];
  const snapshot = async () => new Map(await Promise.all(files.map(async f => [f, await readFile(join(cwd, f), 'utf8')])));
  const restore = async saved => { for (const [f, text] of saved) await writeFile(join(cwd, f), text); };
  const original = await snapshot();

  // With --package-lock-only, npm also updates its record of what is in node_modules, although
  // nothing was installed. The next "npm install" would then skip the new versions.
  const forgetRecord = () => rm(join(cwd, 'node_modules', '.package-lock.json'), { force: true });
  const install = async () => { await forgetRecord(); return npm(cwd, 'install', '--no-audit', '--no-fund'); };

  // Runs `work` and puts the files back when it is interrupted.
  const guarded = async work => {
    const interrupted = () => {
      for (const [f, text] of original) writeFileSync(join(cwd, f), text);
      process.exit(130);
    };
    process.once('SIGINT', interrupted);
    try { return await work(); } finally { process.removeListener('SIGINT', interrupted); }
  };

  return {
    lockName, npmVersion, projects, files, original, readLock, snapshot, restore, forgetRecord, install, guarded,
    hasModules: existsSync(join(cwd, 'node_modules')),
  };
}

// The lockfile without the packages in these folders, and without what is inside them
export function withoutEntries(text, paths) {
  const lock = parse(text);
  for (const path of Object.keys(lock.data.packages)) {
    if (paths.some(p => path === p || path.startsWith(`${p}/`))) delete lock.data.packages[path];
  }
  delete lock.data.dependencies; // the npm 6 copy of the same list, npm writes it again when needed
  return stringify(lock);
}

// Makes npm decide again about these packages only. npm does not always look at new overrides for
// packages that are in the lockfile already, above all in workspaces, but "npm update" does.
export const updateLock = (cwd, names) =>
  npm(cwd, 'update', ...names, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund');
