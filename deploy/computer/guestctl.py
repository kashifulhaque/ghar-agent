#!/usr/bin/env python3
"""Small client for the computer's QMP and guest agent sockets.

Usage:
  guestctl.py qmp EXECUTE [JSON_ARGUMENTS]
  guestctl.py hmp COMMAND
  guestctl.py ping
  guestctl.py exec [--user USER] [--timeout SECONDS] COMMAND

Set COMPUTER_DIR to override ~/.local/share/claude-bot-computer.
`exec` runs COMMAND with `sh -c`, as USER through `runuser -l` when given, and
prints stdout and stderr; the exit code is the command's.
"""
import base64, json, os, socket, sys, time

RUN = os.path.join(os.environ.get("COMPUTER_DIR",
        os.path.expanduser("~/.local/share/claude-bot-computer")), "run")


class Chan:
    def __init__(self, path, timeout):
        self.s = socket.socket(socket.AF_UNIX)
        self.s.settimeout(timeout)
        self.s.connect(path)
        self.buf = b""

    def line(self):
        while b"\n" not in self.buf:
            d = self.s.recv(65536)
            if not d:
                raise EOFError
            self.buf += d
        l, self.buf = self.buf.split(b"\n", 1)
        return json.loads(l) if l.strip() else self.line()

    def send(self, o):
        self.s.sendall(json.dumps(o).encode() + b"\n")

    def call(self, execute, arguments=None):
        msg = {"execute": execute}
        if arguments is not None:
            msg["arguments"] = arguments
        self.send(msg)
        while True:
            r = self.line()
            if "return" in r or "error" in r:
                return r


def qmp(timeout=30):
    c = Chan(os.path.join(RUN, "qmp.sock"), timeout)
    c.line()  # greeting
    c.call("qmp_capabilities")
    return c


def qga(timeout=30):
    c = Chan(os.path.join(RUN, "qga.sock"), timeout)
    sid = int(time.time() * 1000) & 0x7FFFFFFF
    c.s.sendall(b"\xff")
    c.send({"execute": "guest-sync-delimited", "arguments": {"id": sid}})
    # Drop anything up to and including the delimiter byte, then the sync reply.
    while b"\xff" not in c.buf:
        c.buf += c.s.recv(65536)
    c.buf = c.buf.split(b"\xff", 1)[1]
    while True:
        r = c.line()
        if r.get("return") == sid:
            return c


def guest_exec(c, cmd, timeout=60):
    r = c.call("guest-exec", {"path": "/bin/sh", "arg": ["-c", cmd],
                              "capture-output": True})
    pid = r["return"]["pid"]
    end = time.time() + timeout
    while time.time() < end:
        st = c.call("guest-exec-status", {"pid": pid})["return"]
        if st["exited"]:
            dec = lambda k: base64.b64decode(st.get(k, "")).decode(errors="replace")
            return st.get("exitcode", -1), dec("out-data"), dec("err-data")
        time.sleep(0.3)
    raise TimeoutError(cmd)


def main(argv):
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    op = argv[1]
    if op == "qmp":
        r = qmp().call(argv[2], json.loads(argv[3]) if len(argv) > 3 else None)
        print(json.dumps(r))
        return 0 if "return" in r else 1
    if op == "hmp":
        r = qmp().call("human-monitor-command", {"command-line": " ".join(argv[2:])})
        print(r.get("return", r))
        return 0
    if op == "ping":
        r = qga(5).call("guest-ping")
        print(json.dumps(r))
        return 0 if "return" in r else 1
    if op == "exec":
        a, user, timeout = argv[2:], None, 60
        while a and a[0].startswith("--"):
            if a[0] == "--user":
                user = a[1]
            elif a[0] == "--timeout":
                timeout = int(a[1])
            a = a[2:]
        cmd = " ".join(a)
        if user:
            q = "'" + cmd.replace("'", "'\\''") + "'"
            cmd = f"runuser -l {user} -c {q}"
        code, out, err = guest_exec(qga(timeout + 5), cmd, timeout)
        sys.stdout.write(out)
        sys.stderr.write(err)
        return code
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except (OSError, EOFError, TimeoutError) as e:
        print(f"guestctl: {e}", file=sys.stderr)
        sys.exit(1)
