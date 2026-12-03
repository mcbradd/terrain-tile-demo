from copy import deepcopy

import pytest

from tilepipe.release_archive import ReleaseError
from tilepipe.release_ci import verify_core_ci, WORKFLOW
from tilepipe.release_github import REPOSITORY

SHA = "a" * 40
RUN = {"id": 12, "run_number": 5, "run_attempt": 1, "path": WORKFLOW, "head_branch": "main",
       "head_sha": SHA, "event": "push", "status": "completed", "conclusion": "success",
       "repository": {"full_name": REPOSITORY}, "head_repository": {"full_name": REPOSITORY}}


class Api:
    def __init__(self, runs, current=None):
        self.runs, self.current = runs, current or runs[-1]

    def json(self, path):
        return {"total_count": len(self.runs), "workflow_runs": self.runs} if "?" in path else self.current


def test_exact_source_success_is_authenticated():
    assert verify_core_ci(Api([RUN]), SHA)["id"] == 12


@pytest.mark.parametrize("change", [{"status": "in_progress", "conclusion": None}, {"conclusion": "failure"},
                                     {"head_sha": "b" * 40}, {"event": "pull_request"}])
def test_current_failed_pending_foreign_or_pr_run_cannot_inherit_pass(change):
    current = {**deepcopy(RUN), **change}
    with pytest.raises(ReleaseError):
        verify_core_ci(Api([RUN], current), SHA)


def test_newer_failed_run_does_not_fall_back_to_green():
    newer = {**RUN, "id": 13, "run_number": 6, "conclusion": "failure"}
    with pytest.raises(ReleaseError):
        verify_core_ci(Api([RUN, newer]), SHA)


def test_rerun_race_is_not_accepted():
    with pytest.raises(ReleaseError):
        verify_core_ci(Api([RUN], {**RUN, "run_attempt": 2}), SHA)
