"""Run the installed interactive worker without opening a terminal window."""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

settings = json.loads(sys.stdin.readline())
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 45, 160, 0, 0))
child = subprocess.Popen(settings['command'], stdin=slave, stdout=slave, stderr=slave,
                         cwd=settings['project'], start_new_session=True)
os.close(slave)

def stop(_signal=None, _frame=None):
    try:
        os.killpg(child.pid, signal.SIGTERM)
        child.wait(timeout=5)
    except ProcessLookupError:
        pass
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait()
    sys.exit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
deadline = time.monotonic() + 6
pending_prompt = settings['prompt']
try:
    while child.poll() is None:
        if pending_prompt and time.monotonic() >= deadline:
            os.write(master, pending_prompt.encode() + b'\r')
            pending_prompt = None
        readable, _, _ = select.select([master, sys.stdin], [], [], 0.2)
        if master in readable:
            try:
                output = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not output:
                break
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.flush()
        if sys.stdin in readable:
            line = sys.stdin.readline()
            if not line:
                stop()
            os.write(master, line.rstrip('\n').encode() + b'\r')
finally:
    if child.poll() is None:
        stop()
sys.exit(child.returncode or 0)
