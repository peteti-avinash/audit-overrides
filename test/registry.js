// A small npm registry for the tests, so that they do not depend on today's advisories.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import semver from 'semver';

function tar(files) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const head = Buffer.alloc(512);
    head.write(`package/${name}`, 0);
    head.write('0000644\0', 100);
    head.write('0000000\0', 108);
    head.write('0000000\0', 116);
    head.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    head.write('00000000000\0', 136);
    head.write('        ', 148);
    head.write('0', 156);
    head.write('ustar\0' + '00', 257);
    head.write(head.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

// packages: { name: { version: { dependencies, files, … } } }
// advisories: { name: [{ range, severity, title }] }
export async function startRegistry(packages, advisories) {
  const tarballs = new Map();
  let base;
  const server = createServer((request, response) => {
    const url = decodeURIComponent(request.url.split('?')[0]).slice(1);
    const send = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (url === '-/npm/v1/security/advisories/bulk') {
      const chunks = [];
      request.on('data', c => chunks.push(c));
      request.on('end', () => {
        const raw = Buffer.concat(chunks);
        const asked = JSON.parse(request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw);
        const found = {};
        for (const [name, versions] of Object.entries(asked)) {
          const hits = (advisories[name] ?? []).filter(a => versions.some(v => semver.satisfies(v, a.range)));
          if (hits.length) {
            found[name] = hits.map((a, i) => ({
              id: 1000 + i, url: `https://example.test/${name}/${i}`, title: a.title ?? 'Bad thing',
              severity: a.severity ?? 'high', vulnerable_versions: a.range, cwe: [], cvss: { score: 0, vectorString: null },
            }));
          }
        }
        send(200, found);
      });
      return;
    }
    if (tarballs.has(url)) { response.end(tarballs.get(url)); return; }
    if (!packages[url]) { send(404, { error: 'Not found' }); return; }
    const versions = {};
    for (const [version, { files = {}, ...rest }] of Object.entries(packages[url])) {
      const manifest = { name: url, version, ...rest };
      const data = tar({ 'package.json': JSON.stringify(manifest), 'index.js': `module.exports = '${version}';\n`, ...files });
      const file = `${url}/-/${url.split('/').pop()}-${version}.tgz`;
      tarballs.set(file, data);
      versions[version] = {
        ...manifest,
        dist: { tarball: `${base}${file}`, integrity: 'sha512-' + createHash('sha512').update(data).digest('base64'), shasum: createHash('sha1').update(data).digest('hex') },
      };
    }
    const latest = semver.sort(Object.keys(versions).filter(v => !semver.prerelease(v))).at(-1);
    const time = Object.fromEntries(Object.keys(versions).map(v => [v, '2020-01-01T00:00:00.000Z']));
    send(200, { name: url, 'dist-tags': { latest }, versions, time });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${server.address().port}/`;
  return { url: base, close: () => new Promise(done => { server.close(done); server.closeAllConnections?.(); }) };
}
