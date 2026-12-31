// The Helper Agent's local receiver: the Direct360 page on the same computer hands a .360 to it on 127.0.0.1 instead
// of uploading it to the cloud, and the stitch job that follows reads it from here (worker/localSource.js). Only the
// stitched master and the preview go up. The agent runs it beside its jobs, with its pairing file (read on every
// request, so a new pairing needs no restart):
//
//   D360_LOCAL_UPLOADS=<folder> D360_AGENT_CONFIG=~/.direct360-agent.json node worker/receive.js
//
// PUT /upload with the upload's id and ticket (X-Direct360-Upload, X-Direct360-Ticket, from the server's /upload/init)
// stores the body as <folder>/<id>.360 and answers {bytes, probe}: the size and ffprobe's header, which the page sends
// to /upload/complete. Only the Direct360 site (the server's origin) and pages on this computer may send; a file no
// job took is removed after a day.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { probeHeader } from '../src/encoder.js';
import { UPLOAD_ID, uploadTicket } from './localSource.js';

export const RECEIVE_PORT = 47360;
export const KEEP_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SERVER = 'https://direct360.app/api';

/** The agent's pairing file → {server, tokens}: one token per connected user; none while nobody is connected. */
export function readPairing(file) {
  try {
    const { server, token, accounts } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const tokens = [token, ...(Array.isArray(accounts) ? accounts.map((a) => a?.token) : [])].filter((t) => typeof t === 'string' && t);
    const first = Array.isArray(accounts) && accounts[0]?.server;
    const used = first || server;
    return { server: typeof used === 'string' && used ? used : DEFAULT_SERVER, tokens };
  } catch {
    return { server: DEFAULT_SERVER, tokens: [] };
  }
}

/** The Direct360 site (the origin of the server's URL), and pages served on this computer. */
export function originAllowed(origin, server) {
  if (!origin) return false;
  if (origin === new URL(server).origin) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
}

function ticketOk(token, id, ticket) {
  const want = Buffer.from(uploadTicket(token, id));
  const got = Buffer.from(String(ticket ?? ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Removes files older than `keepMs` (a hand-over no job took, or a piece of one that broke off). */
export function sweepOld(dir, keepMs = KEEP_MS, now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > keepMs) fs.rmSync(file, { force: true });
    } catch { /* gone already */ }
  }
}

/** `pairing()` gives the agent's current {server, tokens}. */
export function createReceiver({ dir, pairing, probe = probeHeader, log = () => {} }) {
  return http.createServer(async (req, res) => {
    const { server, tokens } = pairing();
    const origin = req.headers.origin;
    const allowed = originAllowed(origin, server);
    const cors = allowed ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    const send = (status, body) => {
      res.writeHead(status, { ...cors, 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(body));
    };
    if (!allowed) {
      req.resume();
      send(403, { error: 'only the Direct360 site may send files here' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'PUT',
        'Access-Control-Allow-Headers': 'Content-Type, X-Direct360-Upload, X-Direct360-Ticket',
        // Chrome asks a public page's request to this computer first (Private / Local Network Access).
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'PUT' || pathname !== '/upload') {
      req.resume();
      send(404, { error: 'not found' });
      return;
    }
    const id = String(req.headers['x-direct360-upload'] ?? '');
    if (!UPLOAD_ID.test(id) || !tokens.some((token) => ticketOk(token, id, req.headers['x-direct360-ticket']))) {
      req.resume();
      send(403, { error: 'this upload is not for this helper' });
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.360`);
    const part = `${file}.part`;
    const declared = Number(req.headers['content-length']);
    try {
      await pipeline(req, fs.createWriteStream(part));
      const bytes = fs.statSync(part).size;
      if (Number.isFinite(declared) && bytes !== declared) throw new Error(`${bytes} of ${declared} bytes arrived`);
      fs.renameSync(part, file);
    } catch (e) {
      fs.rmSync(part, { force: true });
      log(`upload ${id}: not received (${e.message})`);
      if (!res.headersSent && !res.destroyed) send(400, { error: 'the file did not arrive whole' });
      return;
    }
    const bytes = fs.statSync(file).size;
    let info;
    try {
      info = await probe(file);
    } catch (e) {
      fs.rmSync(file, { force: true });
      log(`upload ${id}: not readable (${e.message})`);
      send(400, { error: 'the file could not be read as a video' });
      return;
    }
    log(`upload ${id}: received ${bytes} bytes`);
    send(200, { bytes, probe: info });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { D360_LOCAL_UPLOADS: dir, D360_AGENT_CONFIG: config } = process.env;
  if (!dir || !config) {
    console.error('receive.js needs D360_LOCAL_UPLOADS and D360_AGENT_CONFIG');
    process.exit(2);
  }
  const port = Number(process.env.D360_RECEIVE_PORT) || RECEIVE_PORT;
  const log = (msg) => console.error(`receiver: ${msg}`);
  fs.mkdirSync(dir, { recursive: true });
  sweepOld(dir);
  setInterval(() => sweepOld(dir), 60 * 60 * 1000).unref();
  const receiver = createReceiver({ dir, pairing: () => readPairing(config), log });
  // A file of many GB takes a while even on this computer: no request time limit.
  receiver.requestTimeout = 0;
  receiver.on('error', (e) => {
    log(e.code === 'EADDRINUSE' ? `port ${port} is in use; the page cannot hand files to this helper` : e.message);
    process.exit(1);
  });
  receiver.listen(port, '127.0.0.1', () => log(`taking files from the page on 127.0.0.1:${port}`));
}
