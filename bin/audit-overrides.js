#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { apply } from '../src/apply.js';
import { fix } from '../src/fix.js';
import { UserError } from '../src/project.js';
import { render, renderApply } from '../src/report.js';

const help = `Usage: audit-overrides [options]
       audit-overrides apply [--dry-run] [--package-lock-only] [--json]

Fixes the vulnerable nested packages that "npm audit fix" leaves behind,
by adding "overrides" to package.json. Run it in the folder with package-lock.json.

With "apply" it makes npm use the overrides that are in package.json already.

  --dry-run            show what would change, then put everything back
  --breaking           also try updates that npm calls breaking (1.x to 2.x)
  --test "<command>"   run this after every step and drop the fixes that break it
  --omit-dev           ignore devDependencies
  --package-lock-only  do not touch node_modules
  --json               print the result as JSON
  --help, --version

Exit code: 0 when nothing vulnerable is left, 1 when something is, 2 on an error.
With "apply": 0 when npm uses every override, 1 when it does not (with --dry-run:
when something has to change), 2 on an error.`;

let values;
let command;
try {
  ({ values, positionals: [command] } = parseArgs({ allowPositionals: true, options: {
    'dry-run': { type: 'boolean' }, breaking: { type: 'boolean' }, test: { type: 'string' },
    'omit-dev': { type: 'boolean' }, 'package-lock-only': { type: 'boolean' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  } }));
  if (command !== undefined && command !== 'apply') throw new Error(`Unknown command: ${command}`);
  const wrong = command && ['breaking', 'test', 'omit-dev'].find(name => values[name] !== undefined);
  if (wrong) throw new Error(`"apply" does not check for vulnerabilities, so it cannot be used with --${wrong}.`);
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
    const options = {
      dryRun: values['dry-run'], breaking: values.breaking, test: values.test,
      omitDev: values['omit-dev'], lockOnly: values['package-lock-only'],
    };
    const result = await (command ? apply : fix)(process.cwd(), options, say);
    if (live) process.stderr.write('\r\x1b[K');
    const show = command ? renderApply : render;
    console.log(values.json ? JSON.stringify(result, null, 2) : show(result, { ...values, color: process.stdout.isTTY && !process.env.NO_COLOR }));
    process.exitCode = (command ? !result.ok : result.after) ? 1 : 0;
  } catch (error) {
    if (live) process.stderr.write('\r\x1b[K');
    console.error(error instanceof UserError ? error.message : `${error.message}\nYour files are unchanged.`);
    process.exitCode = 2;
  }
}
