import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const worker = path.dirname(fileURLToPath(new URL('../worker/handler.py', import.meta.url)));

// A progress post that lands after the result puts the job back to IN_PROGRESS.
test('every progress update is sent before the handler returns its result', () => {
  const script = `
import asyncio, sys, time, types
sys.path.insert(0, ${JSON.stringify(worker)})
sent = []

def slow(job, payload):
    time.sleep(0.4)
    sent.append(payload["progress"])

fake = types.ModuleType("runpod.serverless.modules.rp_progress")
fake._thread_target = slow
for name in ("runpod", "runpod.serverless", "runpod.serverless.modules"):
    sys.modules[name] = types.ModuleType(name)
sys.modules[fake.__name__] = fake
import handler

async def fake_run(argv, stdin_text, on_line):
    on_line('PROGRESS {"phase":"proxy","progress":0}\\n')
    on_line('PROGRESS {"phase":"proxy","progress":100}\\n')
    return 0, b'{"ok": true}\\n'

handler.run_grouped = fake_run
result = asyncio.run(handler.handler({"id": "j", "input": {}}))
print(result["ok"], sorted(sent))
`;
  assert.equal(execFileSync('python3', ['-c', script], { encoding: 'utf8' }).trim(), 'True [0, 100]');
});
