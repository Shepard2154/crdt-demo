import { applyUpdate } from 'yjs';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as sync from 'y-protocols/sync';
import * as awareness from 'y-protocols/awareness';
import { actorFields, errorFields } from './logging.mjs';

export function legacyWebsocket({ postgres, identity, logger }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const sessions = new Set();
  function send(ws, encoder) { if (ws.readyState === ws.OPEN) ws.send(encoding.toUint8Array(encoder)); }
  return {
    async upgrade({ request, socket, head, instance }) {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === '/hocuspocus') return;
      const name = decodeURIComponent(url.pathname.slice(1)) || 'shared-room';
      const token = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? url.searchParams.get('accessToken');
      const actor = identity(token);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !actor) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        throw null;
      }
      let direct;
      try { direct = await instance.openDirectConnection(name, { actor }); }
      catch (error) {
        logger.error('legacy.load_failed', { document_id: name, ...actorFields(actor), ...errorFields(error) });
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        throw null;
      }
      if (socket.destroyed) { await direct.disconnect(); throw null; }
      wss.handleUpgrade(request, socket, head, ws => {
        const document = direct.document;
        const socketId = randomUUID();
        const connection = { socketId, readOnly: false, context: { actor } };
        const controlled = new Set();
        let queue = Promise.resolve();
        let closing;
        const expire = () => ws.close(1008, 'Document expired');
        document.on('expired', expire);
        const fields = { document_id: name, connection_id: socketId, ...actorFields(actor) };
        const broadcast = update => {
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, 0);
          sync.writeUpdate(encoder, update);
          send(ws, encoder);
        };
        const broadcastAwareness = ({ added, updated, removed }, origin) => {
          if (origin === ws) {
            added.forEach(id => controlled.add(id));
            removed.forEach(id => controlled.delete(id));
          }
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, 1);
          encoding.writeVarUint8Array(encoder, awareness.encodeAwarenessUpdate(document.awareness, [...added, ...updated, ...removed]));
          send(ws, encoder);
        };
        const session = {
          close() {
            closing ??= (async () => {
            clearInterval(heartbeat);
            ws.terminate();
            await queue.catch(() => {});
            document.off('update', broadcast);
            document.off('expired', expire);
            document.awareness.off('update', broadcastAwareness);
            awareness.removeAwarenessStates(document.awareness, [...controlled], ws);
            await direct.disconnect();
            sessions.delete(session);
            logger.info('legacy.disconnected', { ...fields, ...postgres?.head(document) });
            })();
            return closing;
          },
        };
        sessions.add(session);
        document.on('update', broadcast);
        document.awareness.on('update', broadcastAwareness);
        ws.on('message', bytes => {
          queue = queue.then(async () => {
            const decoder = decoding.createDecoder(new Uint8Array(bytes));
            const type = decoding.readVarUint(decoder);
            if (type === 0) {
              const subtype = decoding.readVarUint(decoder);
              const payload = decoding.readVarUint8Array(decoder);
              if (subtype === 0) {
                const encoder = encoding.createEncoder();
                encoding.writeVarUint(encoder, 0);
                sync.writeSyncStep2(encoder, document, payload);
                send(ws, encoder);
              } else if (subtype === 1 || subtype === 2) {
                if (postgres) await postgres.acceptUpdate({ document, connection, context: { actor }, type: subtype, payload });
                else await direct.transact(doc => applyUpdate(doc, payload, { connection }));
              } else throw new Error('Invalid sync message');
            } else if (type === 1) {
              awareness.applyAwarenessUpdate(document.awareness, decoding.readVarUint8Array(decoder), ws);
            } else if (type === 3) {
              const encoder = encoding.createEncoder();
              encoding.writeVarUint(encoder, 1);
              encoding.writeVarUint8Array(encoder, awareness.encodeAwarenessUpdate(document.awareness, [...document.awareness.getStates().keys()]));
              send(ws, encoder);
            }
          }).catch(error => {
            logger.error('legacy.sync_failed', { ...fields, ...postgres?.head(document), ...errorFields(error) });
            ws.close(1011, 'Sync failed');
          });
        });
        ws.on('close', () => { void session.close().catch(error => logger.error('legacy.close_failed', errorFields(error))); });
        ws.on('error', error => logger.warn('legacy.socket_error', { ...fields, ...errorFields(error) }));
        let alive = true;
        ws.on('pong', () => { alive = true; });
        const heartbeat = setInterval(() => {
          if (!alive) { ws.terminate(); return; }
          alive = false;
          ws.ping();
        }, 30000);
        heartbeat.unref();
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 0);
        sync.writeSyncStep1(encoder, document);
        send(ws, encoder);
        const states = [...document.awareness.getStates().keys()];
        if (states.length) {
          const presence = encoding.createEncoder();
          encoding.writeVarUint(presence, 1);
          encoding.writeVarUint8Array(presence, awareness.encodeAwarenessUpdate(document.awareness, states));
          send(ws, presence);
        }
        logger.info('legacy.connected', { ...fields, ...postgres?.head(document) });
      });
      throw null; // Upgrade уже обработан; Hocuspocus не должен повторять handshake.
    },
    async close() { await Promise.all([...sessions].map(session => session.close())); wss.close(); },
  };
}
