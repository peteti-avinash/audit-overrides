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
    out.push('', 'To try the breaking updates and keep only those that pass your tests:', '  audit-overrides --breaking --test "npm test"');
  }
  out.push('', dryRun ? 'Dry run: nothing was changed.' : changedFiles.length ? `Changed: ${changedFiles.join(', ')}` : 'Nothing was changed.');
  return out.map(l => l.trimEnd()).join('\n');
}
