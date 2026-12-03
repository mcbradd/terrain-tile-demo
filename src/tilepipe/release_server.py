"""Serve only an immutable candidate under the actual Pages project prefix."""
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
from threading import Thread
from urllib.parse import urlsplit

from tilepipe.release_archive import ReleaseError, tree_files


@contextmanager
def candidate_server(candidate: Path, project_base: str):
    if not re.fullmatch(r"/(?:[a-z0-9][a-z0-9_-]*/)+", project_base):
        raise ReleaseError("Candidate serving requires a bounded absolute project prefix")
    # Validate links before exposing a directory to a browser.
    tree_files(candidate)

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(candidate), **kwargs)

        def do_GET(self):
            if not urlsplit(self.path).path.startswith(project_base):
                self.send_error(404)
                return
            self.path = "/" + self.path[len(project_base):]
            super().do_GET()

        def do_HEAD(self):
            if not urlsplit(self.path).path.startswith(project_base):
                self.send_error(404)
                return
            self.path = "/" + self.path[len(project_base):]
            super().do_HEAD()

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}{project_base}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
