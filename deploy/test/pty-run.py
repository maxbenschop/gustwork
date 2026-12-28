"""Runs a shell command on a pseudo-terminal, as a person at a terminal would, for install.test.ts.

  pty-run.py <command> <wait-for> <type>

Prints everything the terminal showed. When <wait-for> appears, types <type>. Exits with the
command's status, or 124 when it has not ended by itself after 60 seconds (and kills it).
"""
import os
import pty
import select
import sys
import time

command, wait_for, typed = sys.argv[1], sys.argv[2].encode(), sys.argv[3].encode()
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh", "-c", command])

shown = b""
sent = False
status = None
deadline = time.time() + 60
while status is None and time.time() < deadline:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            shown += os.read(fd, 65536)
        except OSError:  # Linux: the terminal's last user has gone
            pass
    if not sent and wait_for in shown:
        os.write(fd, typed)
        sent = True
    done, raw = os.waitpid(pid, os.WNOHANG)
    if done:
        status = os.waitstatus_to_exitcode(raw)
if status is None:
    os.kill(pid, 9)
    os.waitpid(pid, 0)
    status = 124
else:
    # What was still on its way to the terminal when the command ended.
    while select.select([fd], [], [], 0.2)[0]:
        try:
            more = os.read(fd, 65536)
        except OSError:
            break
        if not more:
            break
        shown += more
sys.stdout.write(shown.decode(errors="replace"))
sys.exit(status)
