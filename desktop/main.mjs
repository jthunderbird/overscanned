// Overscanned desktop launcher: the entry point of the single-file builds (Windows .exe, macOS .app,
// Linux binary), compiled with Bun by tools/build-desktop.mjs. It runs the same server as the zip
// and the container, with settings for a home computer:
//
//   - ROMs, saves and the TLS certificate live in an "Overscanned" folder next to the program (or
//     next to the .app on macOS); if that place isn't writable (Program Files, a read-only or
//     translocated .app), in the user's home folder instead.
//   - "Add to library" is on; this computer uses http://localhost, other devices on the network
//     are sent to https (self-signed certificate, made on first start).
//   - The web app is unpacked from the binary into the user's cache folder, once per version.
//   - The default browser opens on start. If Overscanned is already running, it just opens that.
//
// Environment variables (PORT, HTTPS_PORT, ROM_DIR, SAVE_DIR, ROM_UPLOAD, ...) still override.
import { mkdirSync, writeFileSync, existsSync, accessSync, constants } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { homedir, platform, networkInterfaces } from 'node:os';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { assets } from './assets.gen.mjs';

/* global OVERSCANNED_VERSION */
const VERSION = typeof OVERSCANNED_VERSION === 'string' ? OVERSCANNED_VERSION : 'dev';
const env = process.env;
const os = platform();

function writable(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return true;
  } catch { return false; }
}

// the folder the user sees the program in: the .app's parent on macOS, the exe's folder elsewhere
function programFolder() {
  const exe = process.execPath;
  const app = exe.indexOf('.app' + sep + 'Contents' + sep);
  return app > 0 ? dirname(exe.slice(0, app + 4)) : dirname(exe);
}

function dataFolder() {
  const beside = programFolder();
  // macOS runs a downloaded, unmoved app from a random read-only copy (App Translocation)
  if (!beside.includes('AppTranslocation')) {
    const dir = join(beside, 'Overscanned');
    if (writable(dir)) return dir;
  }
  const dir = join(homedir(), 'Overscanned');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cacheFolder() {
  if (os === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Overscanned');
  if (os === 'darwin') return join(homedir(), 'Library', 'Caches', 'Overscanned');
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'overscanned');
}

// write the embedded web app out once per version (the server reads and hashes files on disk)
async function unpackWeb() {
  const root = join(cacheFolder(), 'web-' + VERSION);
  const marker = join(root, '.complete');
  if (VERSION !== 'dev' && existsSync(marker)) return root;
  for (const [rel, embedded] of Object.entries(assets)) {
    const out = join(root, ...rel.split('/'));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, Buffer.from(await Bun.file(embedded).arrayBuffer()));
  }
  writeFileSync(marker, VERSION);
  return root;
}

const portFree = (port) => new Promise((done) => {
  const s = createServer();
  s.once('error', () => done(false));
  s.listen(port, '0.0.0.0', () => s.close(() => done(true)));
});
async function freePort(from) {
  for (let p = from; p < from + 50; p++) if (await portFree(p)) return p;
  throw new Error(`no free port between ${from} and ${from + 49}`);
}

async function runningAt(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/info`, { signal: AbortSignal.timeout(800) });
    const info = await r.json();
    return info && info.library === true;
  } catch { return false; }
}

function openBrowser(url) {
  if (env.OVERSCANNED_NO_BROWSER === '1') return;
  const [cmd, args] = os === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
    : os === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
  } catch { /* no browser launcher: the address is printed */ }
}

// addresses phones and TVs can reach: real network adapters, not Docker, VM or VPN bridges
function lanIps() {
  const virtual = /^(docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|tun|tap|utun|zt|tailscale|wg|lxc|lxd|cni|flannel|cali)/i;
  const ips = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (virtual.test(name)) continue;
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')) ips.push(i.address);
  }
  return ips;
}

// keep the window open on Windows so an error can be read before it closes
async function fail(e) {
  console.error('\nOverscanned could not start: ' + (e?.message || e));
  if (os === 'win32' && process.stdin.isTTY) {
    console.error('Press Enter to close this window.');
    await new Promise((r) => process.stdin.once('data', r));
  }
  process.exit(1);
}

try {
  const PREFERRED_HTTP = Number(env.PORT || 35080);
  if (await runningAt(PREFERRED_HTTP)) {
    const url = `http://localhost:${PREFERRED_HTTP}/`;
    console.log(`Overscanned is already running: ${url}`);
    openBrowser(url);
    setTimeout(() => process.exit(0), 1500);
  } else {
    const data = dataFolder();
    const port = env.PORT ? PREFERRED_HTTP : await freePort(PREFERRED_HTTP);
    const httpsPort = env.HTTPS_PORT ? Number(env.HTTPS_PORT) : await freePort(35443);
    env.PORT = String(port);
    env.HTTPS_PORT = String(httpsPort);
    env.WEB_ROOT ||= await unpackWeb();
    env.ROM_DIR ||= join(data, 'roms');
    env.SAVE_DIR ||= join(data, 'saves');
    env.TLS_CERT ||= join(data, 'certs', 'cert.pem');
    env.TLS_KEY ||= join(data, 'certs', 'key.pem');
    env.ROM_UPLOAD ||= '1';
    mkdirSync(env.ROM_DIR, { recursive: true });
    mkdirSync(env.SAVE_DIR, { recursive: true });
    const readme = join(env.ROM_DIR, 'README.txt');
    if (!existsSync(readme)) {
      writeFileSync(readme, 'Put your own SNES game files (.sfc, .smc or .zip) in this folder, or use\r\n"Add to library" in the app. They appear in the game list on the start screen.\r\n');
    }

    console.log(`Overscanned ${VERSION}\n`);
    await import('../server/server.mjs');
    for (let i = 0; i < 50 && !(await runningAt(port)); i++) await new Promise((r) => setTimeout(r, 100));
    const url = `http://localhost:${port}/`;
    console.log(`\n  Play on this computer:   ${url}`);
    const ips = lanIps();
    if (ips.length) {
      console.log(`  Other devices on your network (phone, TV, tablet):`);
      for (const ip of ips) console.log(`      https://${ip}:${httpsPort}/`);
      console.log('      Each device shows a certificate warning once: choose Advanced > Proceed.');
    }
    console.log(`  Your games and saves:    ${data}`);
    console.log('\n  Keep this window open while playing. Close it to stop Overscanned.\n');
    openBrowser(url);
  }
} catch (e) {
  await fail(e);
}

// the server logs and keeps running; errors after start (a port taken meanwhile) end up here
process.on('uncaughtException', fail);
