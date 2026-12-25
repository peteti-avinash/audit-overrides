const ORDER = ['critical', 'high', 'moderate', 'low', 'info'];
const bySeverity = (a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity) || a.name.localeCompare(b.name);

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
  return rows.map(r => '  ' + r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join('  '));
}

export function render(result, { color, 'dry-run': dryRun, breaking } = {}) {
  const bold = s => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const { before, afterNpm, after, applied, remaining, changedFiles } = result;
  if (!before) return 'npm audit found no vulnerabilities.';
  const out = [`Vulnerabilities: ${before} at the start, ${afterNpm} after "npm audit fix", ${bold(`${after} now`)}`];
  if (applied.length) {
    out.push('', bold(dryRun ? 'Would fix' : 'Fixed'), ...table([...applied].sort(bySeverity).map(f =>
      [f.name, `${f.from.join(', ')} -> ${f.target}`, f.severity, f.breaking ? 'breaking update' : ''])));
  }
  if (remaining.length) {
    out.push('', bold('Not fixed'), ...table([...remaining].sort(bySeverity).map(r => [r.name, r.version, r.severity, r.reason])));
  }
  if (!breaking && remaining.some(r => r.needsBreaking)) {
    out.push('', 'To try the breaking updates too and keep those that pass your tests, add:', '  --breaking --test "npm test"');
  }
  out.push('', dryRun ? 'Dry run: nothing was changed.' : changedFiles.length ? `Changed: ${changedFiles.join(', ')}` : 'Nothing was changed.');
  return out.map(l => l.trimEnd()).join('\n');
}

export function renderApply({ ok, rules, applied, other, modules, problems, leftover, unused, changedFiles }, { color, 'dry-run': dryRun } = {}) {
  const bold = s => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const out = [];
  const section = (title, rows) => { if (rows.length) out.push(...(out.length ? [''] : []), bold(title), ...table(rows)); };
  const versions = ({ from, to }) => (!from.length ? `${to.join(', ')} added` : !to.length ? `${from.join(', ')} removed` : `${from.join(', ')} -> ${to.join(', ')}`);
  section(dryRun ? 'Would apply' : 'Applied', applied.map(a => [a.name, versions(a)]));
  section(dryRun ? 'Would also change' : 'Also changed', other.map(o => [o.name, versions(o)]));
  section(dryRun ? 'Outdated in node_modules' : 'Updated in node_modules', modules.map(m => [m.name, `${m.installed} -> ${m.locked}`]));
  section('Not applied', problems.map(p => [p.rule, p.reason]));
  section('Not needed', unused.map(key => [key, 'no package here uses it']));
  if (leftover.length) {
    section('Not what package.json asks for', leftover.slice(0, 5).map(l => [l.name, l.version, `used by ${l.from[0]}${l.from.length > 1 ? ` and ${l.from.length - 1} more` : ''}`]));
    if (leftover.length > 5) out.push(`  and ${leftover.length - 5} more`);
    out.push(`If this comes from an override that you removed, run: npm update ${leftover.length === 1 ? leftover[0].name : '<package>'}`);
  }
  if (!applied.length && !modules.length && !problems.length) {
    out.unshift(rules ? 'npm uses the overrides in package.json.' : 'There are no overrides in package.json.', ...(out.length ? [''] : []));
  } else out.push('', dryRun ? 'Dry run: nothing was changed.' : changedFiles.length ? `Changed: ${changedFiles.join(', ')}` : modules.length ? 'The lockfile was right already.' : 'Nothing was changed.');
  return out.map(l => l.trimEnd()).join('\n');
}
