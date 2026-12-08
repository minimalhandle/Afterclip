import { createReadStream } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestRelease } from './release.mjs';

const source = path.dirname(fileURLToPath(import.meta.url));
const repository = path.dirname(source);
const output = path.join(source, 'dist');

async function copy(from, to) {
  const destination = path.join(output, to);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(from, destination);
}

async function buildIndex() {
  let html = await readFile(path.join(source, 'index.html'), 'utf8');
  try {
    const { version } = await latestRelease();
    html = html.replace('<span id="version-num"></span>', `<span id="version-num"> · Version ${version}</span>`);
  } catch (error) {
    console.warn(`Couldn't look up the published version during the build: ${error.message}`);
  }
  await writeFile(path.join(output, 'index.html'), html);
}

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await Promise.all([
  buildIndex(),
  copy(path.join(source, '404.html'), '404.html'), // Cloudflare Pages serves it for unknown addresses
  cp(path.join(source, 'assets'), path.join(output, 'assets'), { recursive: true }),
  copy(path.join(repository, 'LICENSE'), 'LICENSE'),
  copy(path.join(source, '_headers'), '_headers'), // Cloudflare Pages headers
  copy(path.join(source, '_routes.json'), '_routes.json'), // Only the release lookup needs a Function
]);

console.log(`Built ${output}`);
if (process.argv.includes('--serve')) {
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
  };

  // Like Cloudflare Pages, unknown addresses get 404.html.
  const notFound = response => {
    response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    createReadStream(path.join(output, '404.html')).pipe(response);
  };

  createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://127.0.0.1');
      const relative = decodeURIComponent(pathname).replace(/^\/+/, '');
      const file = path.resolve(output, relative, pathname.endsWith('/') ? 'index.html' : '');
      const inside = path.relative(output, file);
      if (inside.startsWith('..') || path.isAbsolute(inside) || !(await stat(file)).isFile()) {
        notFound(response);
        return;
      }
      response.writeHead(200, { 'Content-Type': mimeTypes[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      createReadStream(file).pipe(response);
    } catch {
      notFound(response);
    }
  }).listen(8100, '127.0.0.1', () => console.log('Local preview: http://127.0.0.1:8100/'));
}
