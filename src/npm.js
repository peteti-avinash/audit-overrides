// Runs the user's own npm, so its registry, login and proxy settings apply.
import { spawn } from 'node:child_process';

const own = process.env.npm_execpath;
const viaNode = own && /npm-cli\.c?js$/.test(own);

export function run(command, args, { cwd, shell = false, env } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, shell, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', fail);
    child.on('close', code => done({ code, stdout, stderr }));
  });
}

export function npm(cwd, ...args) {
  return viaNode
    ? run(process.execPath, [own, ...args], { cwd })
    : run('npm', args, { cwd, shell: process.platform === 'win32' });
}

// npm prints { "error": … } on stdout when --json is set, or plain text on stderr.
export function messageOf({ stdout, stderr }) {
  try {
    const { error, message } = JSON.parse(stdout);
    const text = error?.summary || error?.detail || message;
    if (text) return text.trim();
  } catch { /* not JSON */ }
  const lines = stderr.split('\n')
    .map(l => l.replace(/^npm (ERR!|error)\s?/, ''))
    .filter(l => l.trim() && !/^npm warn/i.test(l) && !/^(A complete log|\s*\/.*-debug-0\.log)/.test(l));
  return lines.slice(0, 6).join('\n') || 'npm failed without a message';
}

export async function audit(cwd, { omitDev } = {}) {
  const result = await npm(cwd, 'audit', '--json', '--package-lock-only', ...(omitDev ? ['--omit=dev'] : []));
  let data;
  try { data = JSON.parse(result.stdout); } catch { /* handled below */ }
  if (!data?.vulnerabilities) throw new Error(`npm audit failed: ${messageOf(result)}`);
  return data;
}

export async function publishedVersions(cwd, name) {
  if (!/^(@[\w.~-]+\/)?[\w.~-]+$/.test(name)) throw new Error(`Unexpected package name: ${name}`);
  const result = await npm(cwd, 'view', name, 'versions', '--json');
  if (result.code) throw new Error(`npm view ${name} failed: ${messageOf(result)}`);
  return [JSON.parse(result.stdout)].flat(2);
}

export async function manifestOf(cwd, name, version) {
  const result = await npm(cwd, 'view', `${name}@${version}`, 'type', 'exports', 'version', '--json');
  try { return [JSON.parse(result.stdout)].flat()[0] ?? {}; } catch { return {}; }
}
