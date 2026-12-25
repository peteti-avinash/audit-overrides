#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fix, UserError } from '../src/fix.js';
import { render } from '../src/report.js';

const help = `Usage: audit-overrides [options]

Fixes the vulnerable nested packages that "npm audit fix" leaves behind,
by adding "overrides" to package.json. Run it in the folder with package-lock.json.

  --dry-run            show what would change, then put everything back
  --breaking           also try updates that npm calls breaking (1.x to 2.x)
  --test "<command>"   run this after every step and drop the fixes that break it
  --omit-dev           ignore devDependencies
  --package-lock-only  do not touch node_modules
  --json               print the result as JSON
  --help, --version

Exit code: 0 when nothing vulnerable is left, 1 when something is, 2 on an error.`;

let values;
try {
  ({ values } = parseArgs({ options: {
    'dry-run': { type: 'boolean' }, breaking: { type: 'boolean' }, test: { type: 'string' },
    'omit-dev': { type: 'boolean' }, 'package-lock-only': { type: 'boolean' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  } }));
} catch (error) {
  console.error(`${error.message}\n\n${help}`);
  process.exit(2);
}

if (values.help) {
  console.log(help);
} else if (values.version) {
  const { readFile } = await import('node:fs/promises');
  console.log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
} else {
  const live = process.stderr.isTTY;
  const say = text => { if (live) process.stderr.write(`\r\x1b[K${text}…`); };
  try {
    const result = await fix(process.cwd(), {
      dryRun: values['dry-run'], breaking: values.breaking, test: values.test,
      omitDev: values['omit-dev'], lockOnly: values['package-lock-only'],
    }, say);
    if (live) process.stderr.write('\r\x1b[K');
    console.log(values.json ? JSON.stringify(result, null, 2) : render(result, { ...values, color: process.stdout.isTTY && !process.env.NO_COLOR }));
    process.exitCode = result.after ? 1 : 0;
  } catch (error) {
    if (live) process.stderr.write('\r\x1b[K');
    console.error(error instanceof UserError ? error.message : `${error.message}\nYour files are unchanged.`);
    process.exitCode = 2;
  }
}
