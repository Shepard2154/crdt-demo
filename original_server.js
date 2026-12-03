/* global process */

import http from 'node:http';
import * as Y from 'yjs';
import { WebSocketServer } from 'ws';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

const port = Number(process.env.PORT || 1234);
const host = process.env.HOST || '0.0.0.0';

const docs = new Map();
const messageSync = 0;
const messageAwareness = 1;

function getRoomName(req) {
  const raw = (req.url || '').split('?')[0].split('/')[0];
  return raw || 'shared-room';
}

function getOrCreateDoc(roomname) {
  let room = docs.get(roomname);
  if (room) return room;

  const ydoc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(ydoc);
  const conns = new Set();
  const controlledIdsByConn = new Map();
  room = { ydoc, awareness, conns, controlledIdsByConn };
  docs.set(roomname, room);

  ydoc.on('update', (update) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageSync);
    syncProtocol.writeUpdate(encoder, update);
    const msg = encoding.toUint8Array(encoder);
    for (const conn of conns) {
      if (conn.readyState === conn.OPEN) conn.send(msg);
    }
  });

  awareness.on('update', ({ added, updated, removed }, conn) => {
    const changed = added.concat(updated, removed);
    if (conn) {
      const set = controlledIdsByConn.get(conn);
      if (set) {
        for (const id of added) set.add(id);
        for (const id of removed) set.delete(id);
      }
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageAwareness);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(awareness, changed)
    );
    const msg = encoding.toUint8Array(encoder);
    for (const conn of conns) {
      if (conn.readyState === 0 /* OPEN */) conn.send(msg);
    }
  });

  return room;
}

const server = http.createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('y websocket server is running\n');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (conn, req) => {
  const roomname = getRoomName(req);
  const room = getOrCreateDoc(roomname);
  room.conns.add(conn);
  room.controlledIdsByConn.set(conn, new Set());

  conn.on('message', (data) => {
    try {
      const message = new Uint8Array(data);
      const decoder = decoding.createDecoder(message);
      const encoder = encoding.createEncoder();
      const type = decoding.readVarUint(decoder);
      if (type === messageSync) {
        encoding.writeVarUint(encoder, messageSync);
        syncProtocol.readSyncMessage(decoder, encoder, room.ydoc, null);
        if (encoding.length(encoder) > 1) {
          conn.send(encoding.toUint8Array(encoder));
        }
      } else if (type === messageAwareness) {
        const update = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(room.awareness, update, conn);
      }
    } catch (err) {
      console.error('Failed to handle WS message', err);
    }
  });

  conn.on('close', () => {
    const controlled = room.controlledIdsByConn.get(conn);
    if (controlled && controlled.size > 0) {
      awarenessProtocol.removeAwarenessStates(
        room.awareness,
        Array.from(controlled),
        null
      );
    }
    room.controlledIdsByConn.delete(conn);
    room.conns.delete(conn);
  });

  const syncEncoder = encoding.createEncoder();
  syncProtocol.writeSyncStep1(syncEncoder, room.ydoc);
  conn.send(encoding.toUint8Array(syncEncoder));

  const awarenessStates = room.awareness.getStates();
  if (awarenessStates.size > 0) {
    const awarenessEncoder = encoding.createEncoder();
    encoding.writeVarUint(awarenessEncoder, messageAwareness);
    encoding.writeVarUint8Array(
      awarenessEncoder,
      awarenessProtocol.encodeAwarenessUpdate(
        room.awareness,
        Array.from(awarenessStates.keys())
      )
    );
    conn.send(encoding.toUint8Array(awarenessEncoder));
  }
});

function handleServerError(err) {
  if (err.code === 'EADDRINUSE') {
    console.error(
      'Порт ${port} уже занят (вероятно, уже запущен другой node server).'
    );
  } else {
    console.error(
      'Ошибка запуска: код ${err.code}, ${err.message}'
    );
    console.error('Kill любого порта: PORT=1234 npm run server');
  }
  process.exit(1);
}

server.on('error', handleServerError);
wss.on('error', handleServerError);

server.listen(port, host, () => {
  console.log('y-websocket listening on ws://${host}:${port}');
  console.log(
    'Для комнаты в LAN: используйте клиент с ws://<IP-адрес-хоста>:' +
      port +
      ', HOST=0.0.0.0 по умолчанию.'
  );
});