"""Path-safe immutable ZIP inventories and bounded extraction."""

from hashlib import file_digest, sha256
from pathlib import Path
import re
import stat
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile, ZipInfo

MIB = 1024 * 1024
_COMPONENT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*|\.[A-Za-z0-9_-][A-Za-z0-9_.-]*")
_RESERVED = re.compile(r"(?i)(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)")
_DIGEST = re.compile(r"[0-9a-f]{64}")


class ReleaseError(ValueError):
    """A release input did not match its trusted identity or permitted scope."""


def digest_file(path: Path) -> str:
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def require_digest(value, label="SHA-256") -> str:
    if not isinstance(value, str) or not _DIGEST.fullmatch(value):
        raise ReleaseError(f"expected an exact lowercase {label}")
    return value


def safe_path(name: str) -> tuple[str, ...]:
    if not isinstance(name, str) or len(name) > 512:
        raise ReleaseError("invalid release path")
    parts = tuple(name.split("/"))
    if any(not _COMPONENT.fullmatch(part) or _RESERVED.match(part) or part.endswith(".") for part in parts):
        raise ReleaseError(f"unsafe release path: {name!r}")
    return parts


def safe_paths(names) -> None:
    leaves, parents = set(), {}
    for name in sorted(names):
        parts = safe_path(name)
        key = name.casefold()
        if key in leaves or key in parents:
            raise ReleaseError(f"duplicate or ambiguous release path: {name}")
        for depth in range(1, len(parts)):
            prefix = "/".join(parts[:depth])
            folded = prefix.casefold()
            if folded in leaves or parents.setdefault(folded, prefix) != prefix:
                raise ReleaseError(f"ambiguous release directory: {prefix}")
        leaves.add(key)


def inventory(entries, *, max_files: int, max_bytes: int) -> dict[str, dict]:
    if not isinstance(entries, list) or not 0 < len(entries) <= max_files:
        raise ReleaseError("archive inventory has an invalid number of files")
    out = {}
    for entry in entries:
        if not isinstance(entry, dict) or entry.keys() != {"path", "sha256", "bytes"}:
            raise ReleaseError("archive member must have path, SHA-256 and byte length")
        name = entry["path"]
        safe_path(name)
        size = entry["bytes"]
        if type(size) is not int or not 0 <= size <= max_bytes:
            raise ReleaseError(f"invalid archive member size: {name}")
        require_digest(entry["sha256"])
        if name in out:
            raise ReleaseError(f"duplicate archive member: {name}")
        out[name] = entry
    safe_paths(out)
    if sum(entry["bytes"] for entry in out.values()) > max_bytes:
        raise ReleaseError("archive expanded payload exceeds its byte budget")
    return out


def _raise_walk_error(exc):
    raise exc


def tree_files(root: Path) -> list[dict]:
    if not root.is_dir() or root.is_symlink() or root.is_junction():
        raise ReleaseError("expected regular release staging directory")
    files = []
    for directory, subdirectories, filenames in root.walk(on_error=_raise_walk_error):
        for name in [*subdirectories, *filenames]:
            path = directory / name
            relative = path.relative_to(root).as_posix()
            if path.is_symlink() or path.is_junction():
                raise ReleaseError(f"linked release input: {relative}")
            safe_path(relative)
        for name in filenames:
            path = directory / name
            meta = path.lstat()
            if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
                raise ReleaseError("release members must be regular unshared files")
            files.append({"path": path.relative_to(root).as_posix(), "bytes": meta.st_size,
                          "sha256": digest_file(path)})
    files.sort(key=lambda entry: entry["path"])
    safe_paths([entry["path"] for entry in files])
    return files


def pack_tree(root: Path, archive: Path) -> list[dict]:
    """Pack the exact tree reproducibly, with fresh output and no implicit exclusions."""
    files = tree_files(root)
    if not files or archive.resolve().is_relative_to(root.resolve()):
        raise ReleaseError("archive must be outside a nonempty release tree")
    with ZipFile(archive, mode="x", compression=ZIP_DEFLATED, compresslevel=6) as bundle:
        for entry in files:
            name = entry["path"]
            info = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            with (root / name).open("rb") as source, bundle.open(info, "w") as dest:
                _copy(sink=dest, stream=source, expected=entry)
    return files


def _copy(*, sink, stream, expected):
    digest = sha256()
    size = 0
    while chunk := stream.read(1024 * 1024):
        size += len(chunk)
        if size > expected["bytes"]:
            raise ReleaseError(f"archive member exceeded declared size: {expected['path']}")
        sink.write(chunk)
        digest.update(chunk)
    if size != expected["bytes"] or digest.hexdigest() != expected["sha256"]:
        raise ReleaseError(f"member digest or size differs: {expected['path']}")


def extract_verified(archive: Path, output: Path, files: list[dict], *, max_files: int, max_bytes: int) -> None:
    """Verify all members, then publish extraction as one new local directory."""
    expected = inventory(files, max_files=max_files, max_bytes=max_bytes)
    if output.exists() or output.is_symlink() or not output.parent.is_dir():
        raise ReleaseError("extract into a fresh destination with an existing parent")
    if archive.stat().st_size > max_bytes + 1024 * max_files:
        raise ReleaseError("archive exceeds its transport bound")
    try:
        with ZipFile(archive, "r") as bundle:
            members = bundle.infolist()
            if len(members) != len(expected):
                raise ReleaseError("archive member count differs from inventory")
            safe_paths([member.orig_filename for member in members])
            if {member.filename for member in members} != expected.keys():
                raise ReleaseError("archive members differ from inventory")
            with TemporaryDirectory(dir=output.parent, prefix="verify-archive-") as temporary:
                materialized = Path(temporary) / "tree"
                materialized.mkdir()
                for member in members:
                    mode = stat.S_IFMT(member.external_attr >> 16)
                    entry = expected[member.filename]
                    if (member.orig_filename != member.filename or mode not in (0, stat.S_IFREG)
                            or member.is_dir() or member.flag_bits & 1
                            or member.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                            or member.file_size != entry["bytes"]):
                        raise ReleaseError(f"unsupported ZIP member type or size: {member.filename}")
                    target = materialized / member.filename
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with bundle.open(member) as source, target.open("xb") as dest:
                        _copy(sink=dest, stream=source, expected=entry)
                materialized.rename(output)
    except (BadZipFile, RuntimeError, NotImplementedError) as exc:
        raise ReleaseError("invalid or unreadable ZIP archive") from exc


def unpack_transport(archive: Path, output: Path, limits: dict[str, int]) -> None:
    """Open an authenticated Actions wrapper with only its exact expected members."""
    try:
        entries = []
        with ZipFile(archive, "r") as bundle:
            members = bundle.infolist()
            safe_paths([member.orig_filename for member in members])
            if {member.filename for member in members} != limits.keys():
                raise ReleaseError("Actions transport contains unexpected artifact files")
            for member in members:
                name = member.filename
                if not 0 < member.file_size <= limits[name]:
                    raise ReleaseError("Actions transport member exceeds its file bound")
                with bundle.open(member) as file:
                    digest = file_digest(file, "sha256").hexdigest()
                entries.append({"path": name, "bytes": member.file_size, "sha256": digest})
        extract_verified(archive, output, entries, max_files=len(limits), max_bytes=sum(limits.values()))
    except (BadZipFile, RuntimeError, NotImplementedError) as exc:
        raise ReleaseError("invalid Actions transport archive") from exc
