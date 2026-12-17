// Overscanned server: static app + ROM library + save sync. No dependencies.
//
//   HTTP  on PORT (default 8080)
//   HTTPS on HTTPS_PORT (default 8443) when TLS_CERT/TLS_KEY exist. Browsers only allow gamepads and
//         audio on secure origins, so other devices on the LAN should use the https:// address.
//   ROM_DIR  (default ./roms)  : your own game files, listed in the in-app library
//   SAVE_DIR (default ./saves) : battery saves and save states, shared by every device
//   ROM_UPLOAD=1               : allow adding ROM files to ROM_DIR from the app ("Add to library").
//                                Off by default: anyone who can reach the server could then write
//                                files, so turn it on only behind a login or on a trusted network.
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { readFile, writeFile, stat, readdir, mkdir, rename } from 'node:fs/promises';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkInterfaces, hostname } from 'node:os';
import { dirname } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createSelfSignedCert } from './cert.mjs';
import { createHash } from 'node:crypto';
import { HostPads } from './hostpads.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const env = process.env;
const WEB_ROOT = resolve(env.WEB_ROOT || join(here, '../web/public'));
const ROM_DIR = resolve(env.ROM_DIR || join(here, '../roms'));
const SAVE_DIR = resolve(env.SAVE_DIR || join(here, '../saves'));
const PORT = Number(env.PORT || 8080);
const HTTPS_PORT = Number(env.HTTPS_PORT || 8443);
// port the browser should use for https (differs from HTTPS_PORT when Docker remaps it)
const PUBLIC_HTTPS_PORT = Number(env.PUBLIC_HTTPS_PORT || HTTPS_PORT);
const TLS_CERT = env.TLS_CERT || join(here, '../certs/cert.pem');
const TLS_KEY = env.TLS_KEY || join(here, '../certs/key.pem');
const TLS = env.TLS !== '0';
const REDIRECT_LAN_HTTP = env.REDIRECT_LAN_HTTP !== '0';
const MAX_SAVE = 16 * 1024 * 1024;
const HOST_PADS = env.HOST_PADS !== '0';
const ROM_UPLOAD = env.ROM_UPLOAD === '1';
const MAX_ROM = 16 * 1024 * 1024;  // the largest SNES games are 6 MB; leaves room for zips
const ROM_EXT = new Set(['.sfc', '.smc', '.swc', '.fig', '.zip']);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json',
  '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

function inside(root, path) {
  return path === root || path.startsWith(root + sep);
}

async function listRoms(dir, base = dir, out = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) await listRoms(full, base, out);
    else if (ROM_EXT.has(extname(e.name).toLowerCase())) {
      const s = await stat(full);
      out.push({ path: relative(base, full).split(sep).join('/'), name: e.name.replace(/\.[^.]+$/, ''), size: s.size, mtime: s.mtimeMs });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const saveFile = (key) => join(SAVE_DIR, createHash('sha256').update(key).digest('hex').slice(0, 40) + '.bin');

function send(res, code, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...extra });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handle(req, res, secure) {
  const url = new URL(req.url, 'http://x');
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

  // other devices on the LAN need https for controllers and audio
  if (!secure && !local && REDIRECT_LAN_HTTP && httpsServer && !url.pathname.startsWith('/api/')) {
    res.writeHead(302, { Location: `https://${host}:${PUBLIC_HTTPS_PORT}${url.pathname}${url.search}` });
    return res.end();
  }

  if (url.pathname === '/api/info') {
    return send(res, 200, JSON.stringify({ library: true, saves: true, upload: ROM_UPLOAD, hostPads: !!hostPads, httpsPort: httpsServer ? PUBLIC_HTTPS_PORT : null }), TYPES['.json']);
  }
  if (url.pathname === '/api/pads') {
    if (!hostPads) return send(res, 404, 'host controllers disabled');
    return streamPads(req, res);
  }
  if (url.pathname === '/api/roms') {
    return send(res, 200, JSON.stringify(await listRoms(ROM_DIR)), TYPES['.json']);
  }
  if (url.pathname === '/api/rom' && (req.method === 'PUT' || req.method === 'POST')) {
    if (!ROM_UPLOAD) return send(res, 403, 'Adding games is turned off on this server (ROM_UPLOAD=1 turns it on).');
    // a plain file name: no folders, no hidden files, only ROM extensions
    const name = (url.searchParams.get('name') || '').split(/[\\/]/).pop().replace(/[\x00-\x1f<>:"|?*]/g, '').trim();
    if (!name || name.startsWith('.') || name.length > 200 || !ROM_EXT.has(extname(name).toLowerCase())) {
      return send(res, 400, `Not a ROM file name (${[...ROM_EXT].join(', ')})`);
    }
    const target = join(ROM_DIR, name);
    if (!inside(ROM_DIR, target)) return send(res, 400, 'bad name');
    if (existsSync(target)) return send(res, 409, 'A game with this file name is already in the library.');
    if (Number(req.headers['content-length'] || 0) > MAX_ROM) return send(res, 413, 'File too large (16 MB at most).', undefined, { Connection: 'close' });
    try {
      const body = await readBody(req, MAX_ROM);
      if (!body.length) return send(res, 400, 'empty file');
      await mkdir(ROM_DIR, { recursive: true });
      const tmp = join(ROM_DIR, `.${name}.${process.pid}.upload`);
      await writeFile(tmp, body, { flag: 'wx' });
      await rename(tmp, target);
      console.log(`added to the library: ${name} (${body.length} bytes)`);
      return send(res, 201, 'added');
    } catch (e) {
      if (e.code === 413) return send(res, 413, 'File too large (16 MB at most).');
      if (e.code === 'EROFS' || e.code === 'EACCES' || e.code === 'EPERM') return send(res, 500, "The server's roms folder is read-only.");
      console.error('upload failed', e);
      return send(res, 500, 'upload failed');
    }
  }
  if (url.pathname === '/api/rom') {
    const p = resolve(ROM_DIR, url.searchParams.get('path') || '');
    if (!inside(ROM_DIR, p) || !ROM_EXT.has(extname(p).toLowerCase()) || !existsSync(p)) return send(res, 404, 'not found');
    const s = await stat(p);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': s.size, 'Cache-Control': 'no-cache' });
    return createReadStream(p).pipe(res);
  }
  if (url.pathname === '/api/save') {
    const key = url.searchParams.get('key') || '';
    if (!key || key.length > 512) return send(res, 400, 'bad key');
    const file = saveFile(key);
    if (req.method === 'GET') {
      try { return send(res, 200, await readFile(file), 'application/octet-stream'); } catch { return send(res, 404, 'none'); }
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      try {
        const body = await readBody(req, MAX_SAVE);
        await mkdir(SAVE_DIR, { recursive: true });
        await writeFile(file + '.tmp', body);
        await rename(file + '.tmp', file);
        return send(res, 204, '');
      } catch (e) {
        return send(res, e.code === 413 ? 413 : 500, 'save failed');
      }
    }
    return send(res, 405, 'method not allowed');
  }

  // static files
  let path = normalize(join(WEB_ROOT, decodeURIComponent(url.pathname)));
  if (!inside(WEB_ROOT, path)) return send(res, 403, 'forbidden');
  try {
    if ((await stat(path)).isDirectory()) path = join(path, 'index.html');
    if (path === join(WEB_ROOT, 'index.html')) return send(res, 200, await indexHtml(path), TYPES['.html'], { 'Cache-Control': 'no-cache, no-store' });
    const body = await readFile(path);
    // a tagged file never changes (a new build has a new tag)
    const extra = url.searchParams.has('v') ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {};
    return send(res, 200, body, TYPES[extname(path)] || 'application/octet-stream', extra);
  } catch {
    return send(res, 404, 'not found');
  }
}

// Page build tag: a hash of the page's scripts and styles. index.html is sent with an import map that
// adds ?v=<tag> to every script module (and the tag on main.js and the stylesheet), so a new build is
// always fetched in full, even through caching proxies and phone browsers, and tagged files can be
// cached for good. Recomputed when any of the files changes.
let pageTag = { key: '', tag: '', files: [] };
async function listFiles(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) await listFiles(full, out);
    else if (/\.(m?js|css)$/.test(e.name)) out.push(full);
  }
  return out;
}
async function currentTag() {
  const files = [...await listFiles(join(WEB_ROOT, 'js')), ...await listFiles(join(WEB_ROOT, 'css'))].sort();
  const stats = await Promise.all(files.map((f) => stat(f)));
  const key = files.map((f, i) => `${f}:${stats[i].mtimeMs}:${stats[i].size}`).join('|');
  if (key !== pageTag.key) {
    const h = createHash('sha256');
    for (const f of files) h.update(f).update(await readFile(f));
    pageTag = { key, tag: h.digest('hex').slice(0, 12), files };
  }
  return pageTag;
}
async function indexHtml(path) {
  const { tag, files } = await currentTag();
  const imports = {};
  for (const f of files) if (/\.m?js$/.test(f)) {
    const rel = './' + relative(WEB_ROOT, f).split(sep).join('/');
    imports[rel] = `${rel}?v=${tag}`;
  }
  let html = await readFile(path, 'utf8');
  html = html.replace('<head>', `<head>\n  <meta name="overscanned-build" content="${tag}">\n  <script type="importmap">${JSON.stringify({ imports })}</script>`);
  html = html.replace('src="js/main.js"', `src="js/main.js?v=${tag}"`).replace('href="css/app.css"', `href="css/app.css?v=${tag}"`);
  return html;
}

// Controllers connected to this machine, streamed to every open page as server-sent events.
// One message per change with the full state of all pads (a few hundred bytes).
const hostPads = HOST_PADS ? new HostPads().start() : null;
const padClients = new Set();
hostPads?.on('change', () => {
  const msg = `data: ${JSON.stringify(hostPads.list())}\n\n`;
  for (const res of padClients) res.write(msg);
});
setInterval(() => { for (const res of padClients) res.write(': keepalive\n\n'); }, 15000).unref();

function streamPads(req, res) {
  req.socket.setNoDelay(true);
  req.socket.setTimeout(0);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`retry: 2000\ndata: ${JSON.stringify(hostPads.list())}\n\n`);
  padClients.add(res);
  req.on('close', () => padClients.delete(res));
}

const wrap = (secure) => (req, res) => handle(req, res, secure).catch((e) => {
  console.error(e);
  if (!res.headersSent) send(res, 500, 'error');
});

const lanIps = () => Object.values(networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);

// First start: create a self-signed certificate covering this machine's names and addresses.
// HOST_IP / HOST_NAME (comma separated) add the Docker host's LAN address, which the container can't see.
if (TLS && !(existsSync(TLS_CERT) && existsSync(TLS_KEY))) {
  const split = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
  const hosts = ['localhost', '127.0.0.1', hostname(), ...lanIps(), ...split(env.HOST_IP), ...split(env.HOST_NAME)];
  const { cert, key } = createSelfSignedCert({ hosts });
  mkdirSync(dirname(TLS_CERT), { recursive: true });
  mkdirSync(dirname(TLS_KEY), { recursive: true });
  writeFileSync(TLS_CERT, cert);
  writeFileSync(TLS_KEY, key, { mode: 0o600 });
  console.log(`Created self-signed certificate for: ${[...new Set(hosts)].join(', ')}`);
}

let httpsServer = null;
if (TLS && existsSync(TLS_CERT) && existsSync(TLS_KEY)) {
  httpsServer = createHttps({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }, wrap(true));
  httpsServer.listen(HTTPS_PORT, '0.0.0.0');
}
createHttp(wrap(false)).listen(PORT, '0.0.0.0', () => {
  const ips = lanIps();
  console.log(`Overscanned serving ${WEB_ROOT}`);
  console.log(`  ROMs:  ${ROM_DIR}`);
  console.log(`  Saves: ${SAVE_DIR}`);
  console.log(`  Adding games from the app: ${ROM_UPLOAD ? 'on (ROM_UPLOAD=1)' : 'off'}`);
  console.log(`  http://localhost:${PORT}/`);
  if (httpsServer) console.log(`  https on port ${HTTPS_PORT} (container addresses: ${ips.join(', ') || 'none'})`);
  else console.log('  no TLS certificate found: LAN devices will not get controller/audio access (browser rule)');
});
