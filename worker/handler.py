# Runpod's serverless SDK is Python; all the actual work is in render.js.
# render.js prints one JSON result on stdout. Progress is `PROGRESS ` + JSON on
# stderr, forwarded with progress_update so it shows up on GET /status while
# the job is IN_PROGRESS. Other stderr lines are the worker logs.
#
# node runs in its own process group. The handler's finally signals that
# group even after node has exited (SIGTERM, then SIGKILL if the group is
# still there after 3s) so a warm worker does not keep ffmpeg.
# runpod 1.12 installs its own signal handlers and has no is_job_cancelled,
# so this process does not watch for cancel itself.
import asyncio
import json
import os
import signal
import sys
import threading

_proc = None
# ffmpeg progress and aria2 lines can exceed the 64 KiB readline default.
_STDERR_LIMIT = 1024 * 1024
_PROGRESS_WAIT = 15


def _group_alive(pid):
    try:
        os.killpg(pid, 0)
        return True
    except ProcessLookupError:
        return False


async def _wait_group_gone(proc):
    """Reap the leader, then wait until killpg sees nobody left."""
    if proc.returncode is None:
        try:
            await proc.wait()
        except (ProcessLookupError, ChildProcessError):
            pass
    while _group_alive(proc.pid):
        await asyncio.sleep(0.05)


async def kill_group(proc):
    """SIGTERM the process group, then SIGKILL if anyone is left after 3s.

    The leader may already have exited. Grandchildren stay in the group, so
    the signal is sent anyway.
    """
    if proc is None:
        return
    pid = proc.pid
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        await asyncio.wait_for(_wait_group_gone(proc), 3)
    except asyncio.TimeoutError:
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(_wait_group_gone(proc), 1)
        except asyncio.TimeoutError:
            pass
    except asyncio.CancelledError:
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        raise


async def run_grouped(argv, stdin_text, on_stderr_line):
    """Run argv in a new session. Cancel and finally kill the whole group."""
    global _proc
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
        limit=_STDERR_LIMIT,
    )
    _proc = proc
    stdout = b''
    stderr_task = None
    try:
        if stdin_text:
            proc.stdin.write(stdin_text.encode())
        proc.stdin.close()

        async def pump():
            while True:
                try:
                    # readuntil leaves an over-long buffer in place. readline()
                    # turns that into ValueError and drops the bytes.
                    line = await proc.stderr.readuntil(b"\n")
                except asyncio.IncompleteReadError as partial:
                    if partial.partial:
                        on_stderr_line(partial.partial.decode(errors="replace"))
                    return
                except asyncio.LimitOverrunError as overrun:
                    chunk = await proc.stderr.read(max(1, overrun.consumed))
                    if not chunk:
                        return
                    on_stderr_line(chunk.decode(errors="replace"))
                    continue
                except ValueError:
                    chunk = await proc.stderr.read(64 * 1024)
                    if not chunk:
                        return
                    on_stderr_line(chunk.decode(errors="replace"))
                    continue
                if not line:
                    return
                on_stderr_line(line.decode(errors="replace"))

        stderr_task = asyncio.create_task(pump())
        stdout = await proc.stdout.read()
    finally:
        try:
            if stderr_task is not None:
                stderr_task.cancel()
                try:
                    await stderr_task
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    print(f"stderr pump failed: {exc}", file=sys.stderr, flush=True)
        finally:
            # A pump error must not skip this. Signal before the leader is
            # reaped so the group id is still ours.
            try:
                await kill_group(proc)
            finally:
                if _proc is proc:
                    _proc = None
    return proc.returncode, stdout


def send_progress(job, payload):
    # runpod's progress_update posts from a thread it does not hand back. One
    # still in flight can land after the result and leave the job IN_PROGRESS,
    # so start the same post on a thread that can be waited for.
    from runpod.serverless.modules.rp_progress import _thread_target
    thread = threading.Thread(target=_thread_target, args=(job, payload), daemon=True)
    thread.start()
    return thread


async def wait_for_progress(threads, timeout):
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while any(t.is_alive() for t in threads):
        if loop.time() >= deadline:
            print("progress updates still unsent; returning the result", file=sys.stderr, flush=True)
            return
        await asyncio.sleep(0.02)


async def handler(job):
    sends = []

    def on_line(text):
        line = text.rstrip("\n")
        if line.startswith("PROGRESS "):
            try:
                sends.append(send_progress(job, json.loads(line[len("PROGRESS "):])))
            except Exception as e:
                print(f"progress_update failed: {e}", file=sys.stderr, flush=True)
        elif line:
            print(line, file=sys.stderr, flush=True)

    code, stdout = await run_grouped(
        ["node", os.path.join(os.path.dirname(os.path.abspath(__file__)), "render.js")],
        json.dumps(job["input"]),
        on_line,
    )
    await wait_for_progress(sends, _PROGRESS_WAIT)
    lines = stdout.decode(errors="replace").strip().splitlines()
    if not lines:
        return {"error": f"render.js exited {code} with no output"}
    return json.loads(lines[-1])


def main():
    import runpod
    runpod.serverless.start({"handler": handler})


if __name__ == "__main__":
    main()
