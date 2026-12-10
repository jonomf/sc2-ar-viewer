"""
Keeps bridge.py running and restarts it whenever bridge.py or control.json changes,
so it can be iterated on remotely without anyone touching the PC.

control.json: {"args": ["--demo"]}   or {"args": ["C:\\path\\x.SC2Replay"]}   or {"args": []}
Bump any field (e.g. "nonce") to force a restart. {"stop": true} exits the supervisor.
Logs: logs/bridge-<time>.log and bridge.log (latest run).
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CONTROL = os.path.join(HERE, "control.json")
WATCH = [os.path.join(HERE, "bridge.py"), CONTROL]
PIDFILE = os.path.join(HERE, ".sc2pid")
os.makedirs(os.path.join(HERE, "logs"), exist_ok=True)


def mtimes():
    return tuple(os.path.getmtime(p) if os.path.exists(p) else 0 for p in WATCH)


def read_control():
    try:
        with open(CONTROL, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def kill_sc2():
    try:
        with open(PIDFILE) as f:
            pid = int(f.read().strip())
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
        os.remove(PIDFILE)
    except Exception:
        pass


def status(msg):
    line = time.strftime("%H:%M:%S ") + msg
    print(line, flush=True)
    with open(os.path.join(HERE, "supervisor.log"), "a", encoding="utf-8") as f:
        f.write(line + "\n")


def main():
    status("supervisor started")
    while True:
        ctl = read_control()
        if ctl.get("stop"):
            status("stop requested")
            return
        stamp = time.strftime("%Y%m%d-%H%M%S")
        log_path = os.path.join(HERE, "logs", f"bridge-{stamp}.log")
        args = [sys.executable, "-u", os.path.join(HERE, "bridge.py")] + list(ctl.get("args", []))
        status("starting: " + " ".join(args[2:]))
        logf = open(log_path, "w", encoding="utf-8")
        proc = subprocess.Popen(args, cwd=HERE, stdout=logf, stderr=subprocess.STDOUT)
        seen = mtimes()
        reason = None
        while True:
            time.sleep(1)
            if proc.poll() is not None:
                reason = f"bridge exited with code {proc.returncode}"
                break
            if mtimes() != seen:
                reason = "files changed"
                break
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        kill_sc2()
        logf.close()
        try:
            with open(log_path, encoding="utf-8") as src, open(os.path.join(HERE, "bridge.log"), "w", encoding="utf-8") as dst:
                dst.write(src.read())
        except Exception:
            pass
        status("restart: " + reason)
        # after a crash, wait for a code change instead of looping fast
        if reason.startswith("bridge exited"):
            seen = mtimes()
            while mtimes() == seen:
                time.sleep(2)


if __name__ == "__main__":
    main()
