"""Pinned Windows P4 tools, explicit local CLI context, and automatic sandbox cleanup."""

from contextlib import contextmanager
from hashlib import file_digest
from io import BytesIO
import json
import marshal
import os
from pathlib import Path
import re
import socket
import subprocess
import time

PINS = json.loads(Path(__file__).with_name("pins.json").read_text(encoding="utf-8"))
WINDOW_OPTIONS = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}


def verified_binaries(directory: Path) -> dict[str, Path]:
    binaries = {}
    for name, pin in PINS["binaries"].items():
        file = (directory / name).resolve()
        with file.open("rb") as source:
            if file_digest(source, "sha256").hexdigest() != pin["sha256"]:
                raise ValueError(f"{name} does not match the pinned vendor digest")
        binaries[name] = file
    for name, file in binaries.items():
        process = subprocess.run([str(file), "-V"], capture_output=True, check=True, timeout=15, **WINDOW_OPTIONS)
        if f'NTX64/{PINS["release"]}/{PINS["revision"]}'.encode() not in process.stdout:
            raise ValueError(f"{name} does not report the pinned vendor version")
    return binaries


class P4:
    def __init__(self, binary: Path, port: str, sandbox: Path, user: str, client: str):
        if not re.fullmatch(r"127\.0\.0\.1:[0-9]{1,5}", port):
            raise ValueError("the fixture requires an explicit loopback address")
        self.prefix = [str(binary), "-p", port, "-u", user, "-c", client]
        self.sandbox = sandbox
        self.env = {key: value for key, value in os.environ.items() if not key.upper().startswith("P4")}
        self.env.update({"P4ENVIRO": str(sandbox / "empty-settings"), "P4CONFIG": str(sandbox / "empty-config"),
                         "P4TICKETS": str(sandbox / "private-tickets"), "P4TRUST": str(sandbox / "private-trust")})

    def start(self, *args, stdin=None, structured=False):
        command = [*self.prefix, *(["-G"] if structured else []), *args]
        return subprocess.Popen(command, cwd=self.sandbox, env=self.env,
                                stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, **WINDOW_OPTIONS)

    def run(self, *args, stdin=None, structured=False, timeout=20, check=True):
        process = self.start(*args, stdin=stdin, structured=structured)
        try:
            out, err = process.communicate(input=stdin, timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise
        if check and process.returncode:
            raise RuntimeError(f"p4 {args[0]} failed: {(out + err).decode(errors='replace')}")
        return process.returncode, out, err

    def records(self, *args, empty_ok=False):
        code, out, err = self.run(*args, structured=True, check=False)
        stream = BytesIO(out)
        records = []
        while stream.tell() < len(out):
            row = marshal.load(stream)
            if row.get(b"code") == b"stat":
                records.append({k.decode(): v.decode() if isinstance(v, bytes) else v for k, v in row.items()})
            elif not (empty_ok and row.get(b"generic") == 17):
                raise RuntimeError(f"p4 {args[0]} rejected: {row.get(b'data', b'').decode(errors='replace')}")
        if code and (records or not empty_ok or err or not out):
            raise RuntimeError(f"p4 {args[0]} exited {code}")
        return records

    def file(self, file: str) -> bytes:
        return self.run("print", "-q", file)[1]


def tcp_port() -> int:
    with socket.socket() as socket_probe:
        socket_probe.bind(("127.0.0.1", 0))
        return socket_probe.getsockname()[1]


def listening(port: int) -> bool:
    with socket.socket() as socket_probe:
        socket_probe.settimeout(.3)
        return socket_probe.connect_ex(("127.0.0.1", port)) == 0


def verify_loopback_listener(process: subprocess.Popen, endpoint: str) -> None:
    output = subprocess.run(["netstat", "-ano", "-p", "tcp"], capture_output=True, check=True,
                            timeout=10, **WINDOW_OPTIONS).stdout.decode(errors="replace")
    addresses = []
    for line in output.splitlines():
        fields = line.split()
        if len(fields) == 5 and fields[0] == "TCP" and fields[-1] == str(process.pid):
            if fields[2] == "0.0.0.0:0":
                addresses.append(fields[1])
    if addresses != [endpoint]:
        raise RuntimeError("P4 sandbox is not listening only on its explicit loopback endpoint")


@contextmanager
def server(binaries: dict[str, Path], sandbox: Path):
    depot = sandbox / "depot"
    depot.mkdir()
    port = tcp_port()
    endpoint = f"127.0.0.1:{port}"
    author = P4(binaries["p4.exe"], endpoint, sandbox, "demo_author", "demo_author")
    command = [str(binaries["p4d.exe"]), "-r", str(depot), "-p", endpoint,
               "-L", str(sandbox / "server.log"), "-J", str(sandbox / "journal")]
    with (sandbox / "console.log").open("wb") as log:
        process = subprocess.Popen(command, cwd=sandbox, env=author.env,
                                   stdout=log, stderr=subprocess.STDOUT, **WINDOW_OPTIONS)
        try:
            deadline = time.monotonic() + 12
            while not listening(port) and process.poll() is None and time.monotonic() < deadline:
                time.sleep(.05)
            if process.poll() is not None or not listening(port):
                raise RuntimeError("P4 sandbox did not start")
            verify_loopback_listener(process, endpoint)
            info, = author.records("info")
            if Path(info["serverRoot"]).resolve() != depot.resolve() or info["serverAddress"].split(":")[-1] != str(port):
                raise RuntimeError("listener identity differs from the fixture server")
            reviewer = P4(binaries["p4.exe"], endpoint, sandbox, "demo_reviewer", "demo_reviewer")
            yield author, reviewer, endpoint
        finally:
            if process.poll() is None:
                try:
                    author.run("admin", "stop", timeout=5)
                    process.wait(timeout=5)
                except (RuntimeError, subprocess.TimeoutExpired):
                    process.kill()
                    process.wait(timeout=5)
            if listening(port):
                raise RuntimeError("sandbox listener survived cleanup")
