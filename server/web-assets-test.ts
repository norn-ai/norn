import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { staticFile, sendStatic } from './web-assets.ts';
import { assert, bridgeDir, type Sent } from '../testing/fixtures.ts';
test('static files map the two pages, the theme script and hashed assets and reject every other path', () => {
  const dist = path.join(bridgeDir, 'web', 'dist'),
    html = 'text/html; charset=utf-8';
  assert.deepEqual(staticFile('/'), { file: path.join(dist, 'index.html'), type: html, immutable: false });
  assert.deepEqual(staticFile('/connect'), { file: path.join(dist, 'connect.html'), type: html, immutable: false });
  assert.deepEqual(staticFile('/theme.js'), {
    file: path.join(dist, 'theme.js'),
    type: 'text/javascript; charset=utf-8',
    immutable: false,
  });
  for (const [name, type] of [
    ['index-AbC_1.js', 'text/javascript; charset=utf-8'],
    ['index-x.css', 'text/css; charset=utf-8'],
    ['mark.svg', 'image/svg+xml'],
    ['qr.png', 'image/png'],
    ['font.woff2', 'font/woff2'],
  ])
    assert.deepEqual(staticFile('/assets/' + name), { file: path.join(dist, 'assets', name), type, immutable: true });
  for (const p of [
    '/index.html',
    '/connect.html',
    '/connect/',
    '/app.js',
    '/style.css',
    '/assets/',
    '/assets/x.map',
    '/assets/x.html',
    '/assets/x.json',
    '/assets/x.JS',
    '/assets/..',
    '/assets/.js',
    '/assets/../server.ts',
    '/assets/..%2Fserver.ts',
    '/assets/sub/x.js',
    '/assets/x.js/',
    '/api/state',
    '/health',
  ])
    assert.equal(staticFile(p), null, p);
});
test('static responses: pages return 503 before the build, missing assets 404, hashed assets are immutable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-web-')),
    dist = path.join(root, 'dist');
  const send = async (p: string) => {
    const r: Sent = {};
    await sendStatic(
      {
        writeHead(code, headers) {
          r.code = code;
          r.headers = headers;
        },
        end(body) {
          r.body = String(body ?? '');
        },
      },
      staticFile(p, dist)!,
    );
    return r;
  };
  try {
    for (const p of ['/', '/connect']) {
      const r = await send(p);
      assert.equal(r.code, 503);
      assert.equal(r.body, '前端尚未构建，运行 npm run build');
    }
    assert.equal((await send('/assets/index-a.js')).code, 404);
    fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html>');
    fs.writeFileSync(path.join(dist, 'assets', 'index-a.js'), 'export{}');
    const page = await send('/');
    assert.equal(page.code, 200);
    assert.equal(page.body, '<!doctype html>');
    assert.equal(page.headers['Content-Type'], 'text/html; charset=utf-8');
    assert.equal(page.headers['Cache-Control'], 'no-cache');
    const asset = await send('/assets/index-a.js');
    assert.equal(asset.code, 200);
    assert.equal(asset.body, 'export{}');
    assert.equal(asset.headers['Cache-Control'], 'public, max-age=31536000, immutable');
    assert.equal((await send('/assets/index-b.js')).code, 404);
    assert.equal((await send('/connect')).code, 404);
    assert.equal((await send('/theme.js')).code, 404);
    fs.writeFileSync(path.join(dist, 'theme.js'), '(()=>{})();');
    const theme = await send('/theme.js');
    assert.equal(theme.code, 200);
    assert.equal(theme.body, '(()=>{})();');
    assert.equal(theme.headers['Content-Type'], 'text/javascript; charset=utf-8');
    assert.equal(theme.headers['Cache-Control'], 'no-cache');
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('built admin pages load only files the server serves and stay within the CSP', () => {
  const dist = path.join(bridgeDir, 'web', 'dist'),
    read = (f: string) => fs.readFileSync(path.join(dist, f), 'utf8'),
    assets = fs.readdirSync(path.join(dist, 'assets'));
  for (const name of assets) assert.ok(staticFile('/assets/' + name), `dist/assets/${name} cannot be served`);
  for (const html of ['index.html', 'connect.html']) {
    const page = read(html);
    assert.doesNotMatch(
      page,
      /\sstyle=|<style|<script(?![^>]*\ssrc=)|<[a-z][^>]*\son[a-z]+=/i,
      html + ' has an inline style, script or event handler',
    );
    const urls = [...page.matchAll(/\s(?:href|src)="([^"]*)"/g)]
      .map((m) => m[1])
      .filter((u) => !u.startsWith('#') && !u.startsWith('data:image/'));
    assert.ok(
      urls.some((u) => u.endsWith('.js')) && urls.some((u) => u.endsWith('.css')),
      html + ' loads no script or stylesheet',
    );
    for (const url of urls) {
      const asset = staticFile(url);
      assert.ok(asset && fs.existsSync(asset.file), `${html} loads ${url}, which the server does not serve`);
    }
    // The theme script runs as a classic, blocking script ahead of the stylesheet and the app, so a stored theme is applied before first paint.
    const head = page.slice(0, page.indexOf('</head>')),
      theme = head.indexOf('<script src="/theme.js"></script>');
    assert.ok(
      theme >= 0 && theme < head.search(/<link rel="stylesheet"|<script type="module"/),
      html + ' does not run /theme.js before its stylesheet and app',
    );
    assert.match(head, /<meta name="color-scheme" content="light dark">/, html + ' does not offer both color schemes');
  }
  assert.doesNotMatch(read('theme.js'), /^\s*(?:import|export)\b/m, 'theme.js must stay a classic script');
  for (const name of assets.filter((n) => n.endsWith('.css'))) {
    const css = read('assets/' + name);
    assert.doesNotMatch(css, /@import/, name);
    for (const [, url] of css.matchAll(/url\(\s*['"]?([^'")\s]+)/g))
      assert.match(url, /^(?:data:image\/svg\+xml|\/assets\/)/, `${name} loads ${url}`);
  }
  for (const name of assets.filter((n) => n.endsWith('.js'))) {
    const js = read('assets/' + name);
    for (const [, from, dynamic] of js.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g)) {
      const spec = from ?? dynamic,
        file = spec.replace(/^\.\//, '');
      assert.ok(/^[\w.-]+\.js$/.test(file) && assets.includes(file), `${name} imports ${spec}`);
    }
  }
});
