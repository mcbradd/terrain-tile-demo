from pathlib import Path
import importlib.util

import pytest

spec = importlib.util.spec_from_file_location("check_ci_results", Path(__file__).parents[1] / "tools/release/check_ci_results.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def test_missing_browser_skip_cannot_pass(tmp_path):
    path = tmp_path / "results.xml"
    path.write_text('<testsuite><testcase classname="tests.test_viewer" name="test_glsl_compiles_headless">'
                    '<skipped message="manual check: browser missing"/></testcase></testsuite>')
    with pytest.raises(ValueError, match="Undeclared"):
        module.check_results(path)


def test_documented_blender_skip_and_success_are_scoped(tmp_path):
    path = tmp_path / "results.xml"
    path.write_text('<testsuite><testcase classname="tests.test_blender" name="test_blender_rules_script">'
                    '<skipped message="Blender 5.2 not installed"/></testcase><testcase name="pass"/></testsuite>')
    assert module.check_results(path)["cases"] == 2


@pytest.mark.parametrize("xml", ['<testsuite/>', '<testsuite><testcase><failure/></testcase></testsuite>'])
def test_empty_or_failed_suite_is_rejected(tmp_path, xml):
    path = tmp_path / "results.xml"
    path.write_text(xml)
    with pytest.raises(ValueError):
        module.check_results(path)
