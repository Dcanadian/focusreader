import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./site', import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
};

const server = createServer(async (request, response) => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (request.headers.host !== new URL(origin).host) {
    response.writeHead(400).end();
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  try {
    const pathname = decodeURIComponent(new URL(request.url, origin).pathname);
    const file = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    const info = file.startsWith(root + sep) && await stat(file);
    if (!info || !info.isFile() || !/\.(?:html|css|mjs|js|gz|wasm|ico|bcmap|pfb|ttf|icc|bin)$/.test(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'X-Content-Type-Options': 'nosniff',
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    createReadStream(file).on('error', () => response.destroy()).pipe(response);
  } catch {
    response.writeHead(404).end();
  }
});

// A fixed port keeps the address and saved preferences the same between runs.
server.once('error', error => {
  if (error.code !== 'EADDRINUSE') throw error;
  server.listen(0, '127.0.0.1');
});
server.listen(50416, '127.0.0.1');
server.on('listening', () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`FocusReader is running at ${url}`);
  if (process.argv.includes('--open')) {
    spawn('open', [url], { stdio: 'ignore' }).on('error', () => {});
  }
});
