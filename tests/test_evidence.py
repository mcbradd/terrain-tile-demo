"""C01 fixtures verify identity, applicability and exact staged bytes without producer services."""

import hashlib
import subprocess
from copy import deepcopy
from pathlib import Path

import pytest

from tilepipe import evidence
from tilepipe.evidence import EvidenceError

FIXTURES = Path(__file__).parent / "fixtures" / "evidence"


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def write_file(root: Path, relative: str, text: str) -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode())


@pytest.fixture
def vector() -> dict:
    return evidence.parse_json((FIXTURES / "v1" / "contract.json").read_bytes())


@pytest.fixture
def trees(tmp_path, vector) -> tuple[Path, Path]:
    source, runtime = tmp_path / "source", tmp_path / "runtime"
    for directory, files in ((source, vector["source"]), (runtime, vector["runtime"])):
        for relative, text in files.items():
            write_file(directory, relative, text)
    write_file(runtime, "content-manifest.json", vector["detached_content"])
    return source, runtime


def build_content(trees, vector) -> dict:
    return evidence.build_content_manifest(*trees, source_exclusions=vector["policy"]["source"],
                                           runtime_exclusions=vector["policy"]["runtime"])


def measured(vector) -> dict:
    return {key: value for key, value in vector["observations"][0].items() if key != "expected_state"}


def test_two_aoi_fixture_has_exact_known_identities(vector, trees):
    content = build_content(trees, vector)
    release = evidence.build_release_manifest(trees[1])
    assert content == vector["content"]
    assert release == vector["release"]
    assert evidence.verify_content_manifest(
        content, *trees, source_exclusions=vector["policy"]["source"], runtime_exclusions=vector["policy"]["runtime"],
    ) == content["content_id"]
    assert evidence.verify_release_manifest(release, trees[1]) == release["release_id"]
    assert {"data/alpha/tile.json", "data/beta/tile.json"} <= {file["path"] for file in content["files"]}
    assert {"content-manifest.json", "evidence/raw/frames.json", "media/walkthrough.vtt",
            "reports/alpha/index.html"} <= {file["path"] for file in release["files"]}
    assert "content-manifest.json" not in {file["path"] for file in content["files"]}
    assert evidence.canonical_bytes(content) + b"\n" == vector["detached_content"].encode()


def test_cross_language_fixture():
    result = subprocess.run(["node", str(FIXTURES / "verify_fixture.mjs")], check=True, capture_output=True, text=True)
    assert "two manifests and 7 observations agree" in result.stdout


def test_canonical_json_reorders_keys_and_normalizes_portable_numbers():
    value = {"\U00010000": 1, "\ue000": -0.0, "2": 1.25e-5, "10": [1e-7, 12.0, "β", True]}
    expected = '{"10":[1e-7,12,"β",true],"2":0.0000125,"\U00010000":1,"\ue000":0}'
    assert evidence.canonical_bytes(value) == expected.encode()
    assert evidence.canonical_bytes(evidence.parse_json(expected.encode())) == expected.encode()


@pytest.mark.parametrize("ambiguous", [
    b'{"a":1,"a":2}', b'{"outer":{"a":1,"a":2}}', b'{"a":NaN}', b'{"a":1e400}',
    b'{"a":9007199254740993}', b'{"a":"\\ud800"}', b'{"a":"\xff"}',
])
def test_json_rejects_ambiguous_values(ambiguous):
    with pytest.raises(EvidenceError):
        evidence.parse_json(ambiguous)


@pytest.mark.parametrize("source_path", [
    "viewer/terrain.glsl", "data/alpha.elev", "profiles/desktop.toml", "package-lock.json",
], ids=["shader", "AOI-source", "profile", "dependency-lock"])
def test_runtime_input_mutations_invalidate_the_prior_observation(vector, trees, source_path):
    write_file(trees[0], source_path, vector["source"][source_path] + "changed\n")
    changed = build_content(trees, vector)
    assert changed["content_id"] != vector["content"]["content_id"]
    expected = dict(vector["expected_context"], content_id=changed["content_id"])
    assert evidence.observation_state(measured(vector), expected) == "stale"


@pytest.mark.parametrize("field", ["checker_hash", "workload_hash"])
def test_verification_input_mutations_invalidate_observation_only(field, vector, trees):
    expected = dict(vector["expected_context"], **{field: digest("new verification input")})
    assert build_content(trees, vector)["content_id"] == vector["content"]["content_id"]
    assert evidence.observation_state(measured(vector), expected) == "stale"
    changed = evidence.build_observation(dict(measured(vector)["record"], **{field: expected[field]}))
    assert changed["observation_id"] != measured(vector)["observation_id"]
    assert evidence.observation_state(changed, expected) == "current"


@pytest.mark.parametrize("path,reason", [
    ("media/walkthrough.vtt", "caption"), ("docs/public.md", "documentation"),
])
def test_outer_caption_or_prose_mutation_preserves_runtime_identity(path, reason, vector, trees):
    _, runtime = trees
    write_file(runtime, path, "New published text\n")
    vector["policy"]["runtime"][path] = reason
    content = build_content(trees, vector)
    assert content["content_id"] == vector["content"]["content_id"]
    write_file(runtime, "content-manifest.json", evidence.canonical_bytes(content).decode() + "\n")
    assert evidence.build_release_manifest(runtime)["release_id"] != vector["release"]["release_id"]
    assert evidence.observation_state(measured(vector), vector["expected_context"]) == "current"


def test_runtime_bytes_and_new_unlisted_files_cannot_hide_in_verified_manifest(trees, vector):
    write_file(trees[1], "data/beta/tile.json", '{"aoi":"changed"}')
    with pytest.raises(EvidenceError, match="staged inputs"):
        evidence.verify_content_manifest(
            vector["content"], *trees, source_exclusions=vector["policy"]["source"],
            runtime_exclusions=vector["policy"]["runtime"],
        )
    write_file(trees[1], "data/beta/tile.json", vector["runtime"]["data/beta/tile.json"])
    write_file(trees[1], "new-file.html", "cannot be silently omitted")
    with pytest.raises(EvidenceError, match="staged publication"):
        evidence.verify_release_manifest(vector["release"], trees[1])


@pytest.mark.parametrize("path", ["status/attempt.json", "status/verified-release.json", "status/deployed.json"])
def test_mutable_status_cannot_be_staged_even_as_an_exclusion(trees, vector, path):
    write_file(trees[1], path, '{"status":"pending"}')
    vector["policy"]["runtime"][path] = "observation"
    with pytest.raises(EvidenceError, match="non-immutable"):
        build_content(trees, vector)
    with pytest.raises(EvidenceError, match="non-immutable"):
        evidence.build_release_manifest(trees[1])


def test_exclusions_must_be_explicit_existing_files_with_known_reasons(trees, vector):
    with pytest.raises(EvidenceError, match="unsafe"):
        evidence.build_content_manifest(*trees, runtime_exclusions={"media/*": "caption"})
    with pytest.raises(EvidenceError, match="invalid exact exclusion"):
        evidence.build_content_manifest(*trees, runtime_exclusions={"missing.vtt": "caption"})
    with pytest.raises(EvidenceError, match="invalid exact exclusion"):
        evidence.build_content_manifest(*trees, runtime_exclusions={"index.html": "other"})
    tampered = deepcopy(vector["release"])
    tampered["exclusions"].append({"scope": "publication", "path": "unused.txt", "reason": "documentation"})
    with pytest.raises(EvidenceError, match="invalid manifest exclusions"):
        evidence.manifest_id(tampered)


def test_only_release_self_files_are_ignored_in_publication(trees, vector):
    _, runtime = trees
    write_file(runtime, "release-manifest.json", evidence.canonical_bytes(vector["release"]).decode())
    write_file(runtime, "release-manifest.sha256", vector["release"]["release_id"] + "\n")
    assert evidence.verify_release_manifest(vector["release"], runtime) == vector["release"]["release_id"]
    write_file(runtime, "content-manifest.sha256", vector["content"]["content_id"] + "\n")
    assert evidence.build_release_manifest(runtime)["release_id"] != vector["release"]["release_id"]


@pytest.mark.parametrize("path", [
    "/other", "a/../b", "a//b", "a/./b", "a\\b", "a/%2e%2e", "file.png.", "C:/local",
    "aux.txt", "AUX.txt/file", "data/beta/tile.json", "data/BETA/other.bin", "data/beta/tile.json/child",
])
def test_release_manifest_rejects_unsafe_duplicate_or_aliased_paths(path, vector):
    release = deepcopy(vector["release"])
    release["files"].append({"scope": "publication", "path": path, "sha256": "d" * 64})
    with pytest.raises(EvidenceError, match="unsafe|ambiguous|duplicate"):
        evidence.manifest_id(release)


def test_manifest_rejects_unknown_schema_malformed_digest_and_stale_hash(vector):
    with pytest.raises(EvidenceError, match="schema"):
        evidence.manifest_id(dict(vector["content"], schema=2))
    release = deepcopy(vector["release"])
    release["files"][0]["sha256"] += "\n"
    with pytest.raises(EvidenceError, match="sha256"):
        evidence.manifest_id(release)
    release["files"][0]["sha256"] = "d" * 64
    with pytest.raises(EvidenceError, match="digest mismatch"):
        evidence.manifest_id(release)


def test_seven_evidence_kinds_keep_result_separate_from_applicability(vector, trees):
    results = {}
    for row in vector["observations"]:
        observation = {key: value for key, value in row.items() if key != "expected_state"}
        assert evidence.verify_observation(observation, trees[1]) == row["observation_id"]
        result = evidence.observation_state(observation, vector["expected_context"], trees[1])
        assert result == row["expected_state"]
        results[row["record"]["kind"]] = (result, row["record"]["status"])
    assert len(results) == 7
    assert results["deterministic_check"] == ("current", "fail")
    assert results["historical"] == ("historical", "pass")
    assert results["unavailable"] == ("unavailable", "unavailable")
    assert evidence.observation_state(None, vector["expected_context"]) == "missing"


@pytest.mark.parametrize(("key", "value"), [
    ("schema", 2), ("kind", "live"), ("status", "unavailable"), ("content_id", "not an id"),
    ("source_commit", "f" * 40 + "\n"), ("captured_utc", "2026-02-31T13:00:00Z"),
    ("captured_utc", "2026-12-02T22:00:00+00:00"), ("raw_samples", []),
    ("raw_samples", [{"path": "status/attempt.json", "sha256": "a" * 64}]),
    ("artifacts", [{"path": "../report.html", "sha256": "a" * 64}]),
])
def test_bad_observation_records_fail_before_identity(key, value, vector):
    with pytest.raises(EvidenceError):
        evidence.build_observation(dict(measured(vector)["record"], **{key: value}))


def test_observation_normalization_orders_artifacts_and_normalizes_utc(vector):
    observation = measured(vector)
    base = observation["record"]
    extra = {"path": "evidence/a.json", "sha256": digest("extra")}
    first = evidence.build_observation(dict(base, artifacts=[*base["artifacts"], extra]))
    second = evidence.build_observation(
        dict(base, captured_utc="2026-12-02T22:00:00.000Z", artifacts=[extra, *base["artifacts"]]),
    )
    assert first == second
    assert first["observation_id"] != observation["observation_id"]
    with pytest.raises(EvidenceError, match="conflicting artifact"):
        evidence.build_observation(dict(base, artifacts=[dict(base["raw_samples"][0], sha256=digest("other"))]))


def test_raw_sample_tampering_and_observation_digest_tampering_are_invalid(vector, trees):
    observation = measured(vector)
    wrong_digest = dict(observation, observation_id="0" * 64)
    assert evidence.observation_state(wrong_digest, vector["expected_context"]) == "invalid"
    write_file(trees[1], observation["record"]["raw_samples"][0]["path"], "tampered")
    assert evidence.observation_state(observation, vector["expected_context"], trees[1]) == "invalid"
    with pytest.raises(EvidenceError, match="artifact digest mismatch"):
        evidence.verify_observation(observation, trees[1])


@pytest.mark.parametrize(("key", "value"), [("aoi", "beta"), ("profile", "other"), ("workload_id", "B2")])
def test_route_context_rejects_mismatched_evidence(key, value, vector):
    observation = measured(vector)
    assert evidence.observation_state(observation, dict(vector["expected_context"], **{key: value})) == "mismatched"


@pytest.mark.parametrize(("key", "value"), [
    ("aoi", None), ("profile", None), ("checker_hash", None), ("environment", None),
    ("content_id", "partial-digest"), ("environment", {}), ("measurement_scope", {"other": "scope"}),
])
def test_incomplete_or_invalid_expected_context_is_unavailable(key, value, vector):
    expected = dict(vector["expected_context"])
    if value is None:
        expected.pop(key)
    else:
        expected[key] = value
    assert evidence.observation_state(measured(vector), expected) == "unavailable"


def test_environment_and_scope_are_checked_even_when_payload_matches(vector):
    record = measured(vector)["record"]
    updated_display = dict(record["environment"], refresh_hz=144)
    updated_scope = dict(record["measurement_scope"], active_surface_id=digest("coarse surface"))
    for key, value in (("environment", updated_display), ("measurement_scope", updated_scope)):
        expected = dict(vector["expected_context"], **{key: value})
        assert evidence.observation_state(evidence.build_observation(record), expected) == "stale"


def test_commit_is_record_metadata_not_runtime_applicability(vector, trees):
    record = measured(vector)["record"]
    updated = evidence.build_observation(dict(record, source_commit="c" * 40))
    assert updated["observation_id"] != measured(vector)["observation_id"]
    assert updated["record"]["content_id"] == build_content(trees, vector)["content_id"]
    assert evidence.observation_state(updated, vector["expected_context"]) == "current"


@pytest.fixture
def source_repo(tmp_path):
    def git(*args):
        return subprocess.run(["git", *args], cwd=tmp_path, check=True, capture_output=True, text=True).stdout.strip()

    git("init", "--quiet")
    write_file(tmp_path, "source.txt", "before")
    git("add", "source.txt")
    git("-c", "user.name=Evidence Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "source fixture")
    return tmp_path, git, git("rev-parse", "HEAD")


def test_clean_source_rejects_wrong_commit_untracked_and_modified_files(source_repo):
    root, _, head = source_repo
    evidence.require_clean_source(root, head)
    with pytest.raises(EvidenceError, match="does not match"):
        evidence.require_clean_source(root, "0" * 40)
    write_file(root, "untracked.txt", "new bytes")
    with pytest.raises(EvidenceError, match="unrecorded changes"):
        evidence.require_clean_source(root, head)
    (root / "untracked.txt").unlink()
    write_file(root, "source.txt", "local edit")
    with pytest.raises(EvidenceError, match="unrecorded changes"):
        evidence.require_clean_source(root, head)


@pytest.mark.parametrize("flag", ["--assume-unchanged", "--skip-worktree"])
def test_clean_source_rejects_edits_hidden_by_git_index_flags(flag, source_repo):
    root, git, head = source_repo
    git("update-index", flag, "--", "source.txt")
    write_file(root, "source.txt", "hidden edit")
    assert git("status", "--porcelain=v1") == ""
    with pytest.raises(EvidenceError, match="suppress"):
        evidence.require_clean_source(root, head)
