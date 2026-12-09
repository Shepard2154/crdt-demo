import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// A standalone UI host. The fixed upstream proxy keeps browser HTTP and WS same-origin.
export function createDemoServer({ syncServerUrl = process.env.SYNC_SERVER_URL ?? 'http://127.0.0.1:1234' } = {}) {
  const upstream = new URL(syncServerUrl);
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash || upstream.pathname !== '/') {
    throw new Error('SYNC_SERVER_URL must be an HTTP(S) origin, without credentials or a path');
  }
  const transport = upstream.protocol === 'https:' ? https : http;
  const sockets = new Set();
  function proxyRequest(request) {
    return transport.request({ protocol: upstream.protocol, hostname: upstream.hostname,
      port: upstream.port, method: request.method, path: request.url,
      headers: { ...request.headers, host: upstream.host } });
  }
  const server = http.createServer((request, response) => {
    const path = new URL(request.url, 'http://demo').pathname;
    if (path.startsWith('/api/')) {
      const proxy = proxyRequest(request);
      proxy.on('response', remote => { response.writeHead(remote.statusCode, remote.headers); remote.pipe(response); });
      proxy.on('error', () => {
        if (response.headersSent) response.destroy();
        else { response.writeHead(502, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: 'Сервер синхронизации недоступен. Проверьте SYNC_SERVER_URL.' })); }
      });
      response.on('close', () => proxy.destroy());
      request.pipe(proxy);
      return;
    }
    const files = { '/': ['index.html', 'text/html'], '/client.js': ['client.js', 'text/javascript'] };
    const file = Object.hasOwn(files, path) && files[path];
    if (request.method !== 'GET' || !file) { response.writeHead(404); response.end(); return; }
    try {
      const content = readFileSync(new URL('./public/' + file[0], import.meta.url));
      response.writeHead(200, { 'Content-Type': file[1] + '; charset=utf-8' }); response.end(content);
    } catch { response.writeHead(503); response.end('Demo build missing. Run npm run build in demo/.'); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (request, socket, head) => {
    if (new URL(request.url, 'http://demo').pathname !== '/hocuspocus') { socket.destroy(); return; }
    const proxy = proxyRequest(request);
    proxy.on('upgrade', (response, remote, remoteHead) => {
      socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n` +
        Object.entries(response.headers).map(([key, value]) => `${key}: ${value}\r\n`).join('') + '\r\n');
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      socket.pipe(remote).pipe(socket);
      socket.on('close', () => remote.destroy());
      remote.on('close', () => socket.destroy());
      remote.on('error', () => socket.destroy());
    });
    proxy.on('response', response => { response.resume(); socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); });
    proxy.on('error', () => socket.destroy());
    socket.on('error', () => proxy.destroy());
    socket.on('close', () => proxy.destroy());
    proxy.end();
  });
  server.stop = () => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = createDemoServer();
  server.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1', () => console.log('Demo listening on port ' + server.address().port));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.stop());
}
