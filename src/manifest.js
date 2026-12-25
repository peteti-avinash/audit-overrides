// Reads and edits package.json without changing its formatting.

export function parse(text) {
  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? '  ';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const end = text.match(/\s*$/)[0];
  return { data: JSON.parse(text.replace(/^\uFEFF/, '')), indent, eol, end };
}

export function stringify({ data, indent, eol, end }) {
  return JSON.stringify(data, null, indent).replaceAll('\n', eol) + end;
}

// Sets one value. Two shapes are merged instead of overwritten:
//   "a": "1.0.0" becomes "a": { ".": "1.0.0", "b": … } when b below a is set
//   "a": { "b": … } keeps b and gets "." when a itself is set
export function setValue(data, path, value) {
  let at = data;
  for (const key of path.slice(0, -1)) {
    if (typeof at[key] === 'string') at[key] = { '.': at[key] };
    at = at[key] ??= {};
  }
  const last = path.at(-1);
  if (at[last] && typeof at[last] === 'object') at[last]['.'] = value;
  else at[last] = value;
}
