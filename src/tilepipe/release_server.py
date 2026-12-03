"""Serve an immutable candidate at the Pages prefix with native video seeking."""
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import sys
from threading import Thread
from urllib.parse import unquote, urlsplit

from tilepipe.release_archive import ReleaseError, safe_path, tree_files

_VIDEO = "media/walkthrough.mp4"


def _range(value: str, size: int) -> tuple[int, int] | None:
    match = re.fullmatch(r"bytes=(\d{0,18})-(\d{0,18})", value.strip(), flags=re.ASCII)
    if not match or not size:
        return None
    first, last = match.groups()
    if first:
        lower = int(first)
        upper = min(size - 1, int(last)) if last else size - 1
    elif last and int(last):
        lower, upper = max(0, size - int(last)), size - 1
    else:
        return None
    return (lower, upper) if lower <= upper else None


@contextmanager
def candidate_server(candidate: Path, project_base: str):
    if not re.fullmatch(r"/(?:[a-z0-9][a-z0-9_-]*/)+", project_base):
        raise ReleaseError("Candidate serving requires a bounded absolute project prefix")
    # Validate the exact tree before exposing it to the browser.
    tree_files(candidate)

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(candidate), **kwargs)

        def translate_path(self, path):
            # Keep self.path intact so directory redirects include the Pages base.
            return super().translate_path("/" + path[len(project_base):])

        def send_head(self):
            raw_path = urlsplit(self.path).path
            if not raw_path.startswith(project_base):
                self.send_error(404)
                return None
            try:
                name = unquote(raw_path[len(project_base):], errors="strict")
                local = name.removesuffix("/")
                if local:
                    safe_path(local)
                if name == "/":
                    raise ReleaseError("ambiguous project path")
            except (ReleaseError, UnicodeError):
                self.send_error(404)
                return None

            self.range_length = None
            ranges = self.headers.get_all("Range", [])
            if name != _VIDEO or not ranges or self.headers.get("If-Range"):
                return super().send_head()
            try:
                media = (candidate / _VIDEO).open("rb")
            except OSError:
                self.send_error(404)
                return None
            size = os.fstat(media.fileno()).st_size
            interval = _range(ranges[0], size) if len(ranges) == 1 else None
            if interval is None:
                media.close()
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return None
            first, last = interval
            self.range_length = last - first + 1
            media.seek(first)
            self.send_response(206)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Range", f"bytes {first}-{last}/{size}")
            self.send_header("Content-Length", str(self.range_length))
            self.end_headers()
            return media

        def copyfile(self, source, output):
            if self.range_length is None:
                return super().copyfile(source, output)
            remaining = self.range_length
            while remaining:
                chunk = source.read(min(64 * 1024, remaining))
                if not chunk:
                    raise OSError("Immutable candidate media changed during a range request")
                output.write(chunk)
                remaining -= len(chunk)

        def end_headers(self):
            if urlsplit(self.path).path == project_base + _VIDEO:
                self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def log_message(self, *_args):
            pass

    class Server(ThreadingHTTPServer):
        request_queue_size = 128

        def handle_error(self, request, address):
            if not isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
                super().handle_error(request, address)

    server = Server(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}{project_base}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
