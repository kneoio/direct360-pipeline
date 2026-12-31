import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReceiver, originAllowed, readPairing, sweepOld } from '../worker/receive.js';
import { localSourceId, localSourcePath, uploadTicket } from '../worker/localSource.js';

const SERVER = 'https://direct360.app/api';
const TOKEN = 'a'.repeat(64);

async function withReceiver(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-recv-'));
  const receiver = createReceiver({ dir, pairing: () => ({ server: SERVER, tokens: ['b'.repeat(64), TOKEN] }), probe: async (file) => ({ format: { duration: '12.5' }, file }) });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${receiver.address().port}`;
  try {
    await fn({ dir, base });
  } finally {
    receiver.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a local source is named local:<upload id>; anything else is not one', () => {
  assert.equal(localSourceId('local:1765000000000-ab12cd'), '1765000000000-ab12cd');
  assert.equal(localSourceId('https://x/source.mp4'), null);
  assert.equal(localSourceId('local:../etc/passwd'), null);
  assert.equal(localSourcePath('abc', { D360_LOCAL_UPLOADS: '/u' }), path.join('/u', 'abc.360'));
  assert.throws(() => localSourcePath('abc', {}), /D360_LOCAL_UPLOADS/);
});

test('the Direct360 site and pages on this computer may send; other sites may not', () => {
  assert.ok(originAllowed('https://direct360.app', SERVER));
  assert.ok(originAllowed('http://localhost:5174', SERVER));
  assert.ok(!originAllowed('https://evil.example', SERVER));
  assert.ok(!originAllowed('https://direct360.app.evil.example', SERVER));
  assert.ok(!originAllowed(undefined, SERVER));
});

test('the page hands a file over with its ticket: stored as <id>.360, answered with its size and header', async () => {
  await withReceiver(async ({ dir, base }) => {
    const pre = await fetch(`${base}/upload`, { method: 'OPTIONS', headers: { Origin: 'https://direct360.app', 'Access-Control-Request-Private-Network': 'true' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://direct360.app');
    assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');

    const id = '1765000000000-ab12cd';
    const res = await fetch(`${base}/upload`, {
      method: 'PUT',
      headers: { Origin: 'https://direct360.app', 'X-Direct360-Upload': id, 'X-Direct360-Ticket': uploadTicket(TOKEN, id) },
      body: Buffer.alloc(1000, 7),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.bytes, 1000);
    assert.equal(body.probe.format.duration, '12.5');
    assert.equal(fs.statSync(path.join(dir, `${id}.360`)).size, 1000);
  });
});

test('a wrong ticket, another site or no origin is refused and nothing is stored', async () => {
  await withReceiver(async ({ dir, base }) => {
    const id = 'up-1';
    const put = (headers) => fetch(`${base}/upload`, { method: 'PUT', headers: { 'X-Direct360-Upload': id, ...headers }, body: 'x' });
    assert.equal((await put({ Origin: 'https://direct360.app', 'X-Direct360-Ticket': uploadTicket('other', id) })).status, 403);
    assert.equal((await put({ Origin: 'https://evil.example', 'X-Direct360-Ticket': uploadTicket(TOKEN, id) })).status, 403);
    assert.equal((await put({ 'X-Direct360-Ticket': uploadTicket(TOKEN, id) })).status, 403);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

test('a file no job took is removed after a day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-sweep-'));
  try {
    const old = path.join(dir, 'old.360');
    const fresh = path.join(dir, 'fresh.360');
    fs.writeFileSync(old, 'x');
    fs.writeFileSync(fresh, 'x');
    const day = 24 * 60 * 60 * 1000;
    fs.utimesSync(old, new Date(Date.now() - day - 60_000), new Date(Date.now() - day - 60_000));
    sweepOld(dir);
    assert.deepEqual(fs.readdirSync(dir), ['fresh.360']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the pairing is read from the agent file; without one nothing is taken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd360-pair-'));
  try {
    const file = path.join(dir, '.direct360-agent.json');
    assert.deepEqual(readPairing(file), { server: 'https://direct360.app/api', tokens: [] });
    fs.writeFileSync(file, JSON.stringify({ server: 'http://x/api', token: 'abc', web: '' }));
    assert.deepEqual(readPairing(file), { server: 'http://x/api', tokens: ['abc'] });
    fs.writeFileSync(file, JSON.stringify({ server: 'http://y/api', accounts: [{ server: 'http://x/api', token: 'a1' }, { server: 'http://x/api', token: 'a2' }] }));
    assert.deepEqual(readPairing(file), { server: 'http://x/api', tokens: ['a1', 'a2'] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
