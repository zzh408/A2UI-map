"""Build the Windows source archive or verify a clean, dependency-free launch."""
import json
import ctypes
from ctypes import wintypes
import subprocess
import sys
import tempfile
import time
import zipfile
import re
import shutil
import socket
from pathlib import Path
from urllib.request import build_opener, ProxyHandler

root = Path(__file__).resolve().parents[1]
plan = json.loads((root / "workflow.json").read_text(encoding="utf-8-sig"))
archive = root / "A2UI-Map-Windows.zip"
prefix = "A2UI-Map/"
# Explicit inputs/outputs only. Never enumerate or copy the user's local .env.
names = set(plan["delivery"]["inputs"])
for stage in ("upstream", "map"):
    names.update(plan[stage]["inputs"] + plan[stage]["outputs"] + [plan[stage]["report"]])
for name in names:
    path = (root / name).resolve(strict=True)
    if (not path.is_relative_to(root) or path.is_symlink() or not path.is_file()
        or any(part in (".git", "node_modules", ".official-labs", ".workflow-v35")
               or (part.startswith(".env") and part != ".env.example") for part in Path(name).parts)):
        raise ValueError("Unexpected archive input")
    if path != root / name:
        raise ValueError("Redirected input")
fields = [line.split("=", 1) for line in (root / ".env.example").read_text(encoding="utf-8").splitlines()
          if line and not line.startswith("#")]
assert len(dict(fields)) == len(fields), "Duplicate template entry"
key_names = {"MODEL_API_KEY", "STT_API_KEY", "DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY",
             "OPENAI_REALTIME_API_KEY", "MODELBEST_API_KEY", "REALTIME_API_KEY"}
assert {name for name, _ in fields if name.endswith("_API_KEY")} == key_names
assert all(not value for name, value in fields
           if name in key_names or name in {"QWEN_WORKSPACE_ID", "REALTIME_WS_URL", "MODEL_BASE_URL", "STT_BASE_URL"})

def build():
    with zipfile.ZipFile(archive, "w") as bundle:
        for name in sorted(names):
            entry = zipfile.ZipInfo(prefix + name, (2026, 12, 30, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            bundle.writestr(entry, (root / name).read_bytes(), compresslevel=9)
    print(archive.name, len(names), "files", archive.stat().st_size, "bytes")

def rebuild():
    """Fresh lockfile rebuild in an empty directory using only the local npm cache."""
    executable = shutil.which("npm.cmd" if sys.platform == "win32" else "npm")
    if not executable:
        raise RuntimeError("npm unavailable")
    with tempfile.TemporaryDirectory(prefix="A2UI map rebuild ") as temp:
        dest = Path(temp).resolve(strict=True)
        for name in plan["map"]["inputs"]:
            path = dest / name
            if not path.resolve().is_relative_to(dest):
                raise ValueError("Unexpected rebuild input")
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / name, path)
        assert not (dest / ".env").exists()
        subprocess.run([executable, "ci", "--offline", "--no-fund", "--no-audit", "--ignore-scripts"],
                       cwd=dest, check=True, timeout=180)
        subprocess.run([executable, "run", "build"], cwd=dest, check=True, timeout=120)
        for name in ("package-lock.json", "data/catalog.json", "a2ui-map-offline.html",
                     "web.html", "THIRD-PARTY.txt", "vendor/ws.cjs"):
            assert (dest / name).read_bytes() == (root / name).read_bytes(), name
    print("Clean offline rebuild PASS: both pages, catalog, lockfile, ws and third-party notices match.")

def check_port(port):
    # Match the actual launcher's Node socket options on Windows, including
    # when old HTTP connections are in TIME_WAIT after a successful check.
    script = """const s = require('node:net').createServer();
        s.on('error', () => process.exit(1));
        s.listen(Number(process.argv[1]), '127.0.0.1', () => s.close());"""
    for delay in [0, .25, .5, 1]:
        time.sleep(delay)
        if subprocess.run(["node", "-e", script, str(port)], timeout=5).returncode == 0:
            return
    raise RuntimeError(f"Cannot bind the local server to port {port}")

def check(isolated=False):
    with tempfile.TemporaryDirectory(prefix="Windows 解压验证 ") as out:
        dest = Path(out) / "A2UI-Map"
        with zipfile.ZipFile(archive) as bundle:
            assert sorted(bundle.namelist()) == sorted(prefix + name for name in names)
            assert bundle.testzip() is None
            for name in names:
                assert bundle.read(prefix + name) == (root / name).read_bytes()
            links = 0
            for name in (item for item in names if item.endswith(".md")):
                for link in re.findall(r"\]\(([^)]+)\)", bundle.read(prefix + name).decode("utf-8")):
                    if not link.startswith(("http://", "https://", "#")):
                        assert link.split("#")[0] in names, link
                        links += 1
            print("Local documentation links PASS:", links)
            bundle.extractall(out)
        assert not (dest / ".env").exists() and not (dest / "node_modules").exists()
        # Avoid interacting with a user's running instance or killing it.
        port = 4319
        if isolated:
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = probe.getsockname()[1]
        check_port(port)
        # Own just this new process tree. No system-wide process enumeration
        # and no dependence on a PID still referring to the same process.
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateJobObjectW.restype = wintypes.HANDLE
        kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        job = kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        process = None
        try:
            # Do not start the batch file until the hidden shell is in the job.
            process = subprocess.Popen(["cmd.exe", "/d", "/q"], cwd=dest,
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
            if not kernel.AssignProcessToJobObject(job, int(process._handle)):
                err = ctypes.get_last_error()
                process.terminate()
                raise ctypes.WinError(err)
            if isolated:
                # Exercise the shipped launcher in check mode, then the exact
                # same exported app in this clean copy, leaving port 4319 alone.
                process.stdin.write(b"call start.cmd --check\r\n")
                process.stdin.write((
                    'node --input-type=module -e "import { createApp } from \'./server.mjs\';'
                    f' createApp().listen({port}, \'127.0.0.1\')"\r\n'
                ).encode("ascii"))
            else:
                process.stdin.write(b"start.cmd --no-open\r\n")
            process.stdin.flush()
            opener = build_opener(ProxyHandler({}))
            address = f"http://127.0.0.1:{port}/"
            for _ in range(50):
                if process.poll() is not None:
                    raise RuntimeError("Launcher exited before serving")
                try:
                    with opener.open(address, timeout=1) as response:
                        assert response.read() == (dest / "web.html").read_bytes()
                    break
                except OSError:
                    time.sleep(.15)
            else:
                raise RuntimeError("Local server not ready")
            assert (dest / ".env").read_bytes() == (dest / ".env.example").read_bytes()
            with opener.open(address+"api/status", timeout=2) as response:
                status = json.load(response)
                assert not status["model"]["ready"] and not status["stt"]["ready"]
                assert not status["realtime"]["ready"] and status["realtime"]["label"] == "MiniCPM"
            with opener.open(address+"capture.worklet.js", timeout=2) as response:
                assert response.read() == (dest / "src" / "capture.worklet.js").read_bytes()
            subprocess.run(["node", "tests/portable.mjs", str(dest), str(port)], cwd=root, check=True, timeout=60)
            # Check reload in an isolated, empty installation. These values
            # never leave the temporary directory and no provider is called.
            template = (dest / ".env.example").read_text(encoding="utf-8")
            probe = template.replace("MODEL_PROVIDER=openai", "MODEL_PROVIDER=DeepSeek").replace(
                "STT_PROVIDER=openai", "STT_PROVIDER=deepseek").replace(
                "\nDEEPSEEK_API_KEY=\n", "\nDEEPSEEK_API_KEY=local-fixture-only\n")
            (dest / ".env").write_text(probe, encoding="utf-8")
            with opener.open(address+"api/status", timeout=2) as response:
                changed = json.load(response)
                assert changed["model"]["ready"] and changed["stt"]["ready"] and changed["stt"]["wav"]
                assert changed["revision"] != status["revision"] and "local-fixture-only" not in str(changed)
            (dest / ".env").write_text(template, encoding="utf-8")
            with opener.open(address+"api/status", timeout=2) as response:
                cleared = json.load(response)
                assert not cleared["model"]["ready"] and not cleared["stt"]["ready"]
            print("PASS: reloaded and cleared settings on the same running server.")
            if not isolated:
                subprocess.run(["node", "server.mjs"], cwd=dest, timeout=6, check=True)
                subprocess.run(["node", "server.mjs", "--stop"], cwd=dest, timeout=6, check=True)
                check_port(port)
                print("PASS: reused and stopped this copy only.")
        finally:
            kernel.TerminateJobObject(job, 0)
            kernel.CloseHandle(job)
            if process is not None:
                process.stdin.close()
                process.wait(timeout=5)
        check_port(port)
        print("Archive PASS: matched every byte, no secrets or installed dependencies, blank config initialized.")

if __name__ == "__main__":
    if sys.argv[1:] == ["--check"]:
        check()
    elif sys.argv[1:] == ["--check-isolated"]:
        check(isolated=True)
    elif sys.argv[1:] == ["--check-rebuild"]:
        rebuild()
    elif not sys.argv[1:]:
        build()
    else:
        raise SystemExit("Usage: python tools/package.py [--check|--check-isolated|--check-rebuild]")

