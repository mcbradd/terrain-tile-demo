"""Aesthetic scope is separately attributable and bound to actual output files."""

import pytest

from tilepipe.evidence import parse_json
from tilepipe.public_asset_evidence import publish_asset_evidence
from tilepipe.release_art_review import ART_REVIEW, RUBRIC, check_art_review
from tilepipe.release_archive import ReleaseError, digest_file
from test_public_asset_evidence import ROOT, catalog  # noqa: F401
from test_release_presentation import CONTENT, COMMIT, envelope, observation, png, write


@pytest.fixture
def review(catalog):  # noqa: F811
    publish_asset_evidence(ROOT, catalog)
    images = set()

    def image(label):
        path = f"evidence/images/{label}.png"
        assert path not in images
        images.add(path)
        return {"path": path, "sha256": write(catalog, path, png(len(images)))}

    camera = {"eye": [1, 2, 3], "target": [0, 0, 0]}
    profiles = ("workstation", "mobile_ar", "integrated_laptop")
    recipe = {name: write(catalog, f"look/{name}.json", (ROOT / "look" / f"{name}.json").read_bytes())
              for name in ("opaque", "additive")}
    terrain, studio = [], []
    for aoi in ("anza_borrego_01", "st_helens_01"):
        grid = "1" * 64
        tile = write(catalog, f"data/{aoi}/tile.json", {"tile_id": aoi, "profiles": dict.fromkeys(profiles, {}),
                                                          "terrain_geometry": {"grid_sha256": grid}})
        for profile, modes in zip(profiles, (
                [("opaque-terrain", "overview", "neutral"), ("opaque-terrain", "top", "neutral")],
                [("optical-additive-preview", "close", "bright")], [("opaque-class", "side", "high-detail")]), strict=True):
            views = [{"mode": mode, "angle": angle, "backdrop": backdrop, "camera": camera,
                      "look_sha256": recipe["additive" if mode.startswith("optical") else "opaque"],
                      "layers": ["contours", "entities", "scatter", "streams"]} for mode, angle, backdrop in modes]
            terrain.append({**image(aoi + "-" + profile), "aoi": aoi, "profile": profile,
                            "tile_sha256": tile, "grid_sha256": grid, "views": views})
    for asset in ("ent_generator_portable_a", "ent_scan_avocado_a"):
        path = catalog / f"data/entities/{asset}/entity.json"
        descriptor = parse_json(path.read_bytes())
        row = {**image(asset), "asset": asset, "revision": descriptor["revision"], "descriptor_sha256": digest_file(path),
               "camera": camera, "lighting": "Fixture neutral fill", "views": ["front", "side", "top", "ground-scale"],
               "reviewed_lods": {item["file"]: item["sha256"] for item in descriptor["lods"]}}
        if asset.startswith("ent_generator"):
            row["views"].extend(["authored-source", "grayscale", "tabletop-silhouette"])
            maps = descriptor["material"]["maps"]
            row.update(source_blend_sha256=descriptor["source_blend_sha256"], channels={
                "base_color": maps["base_color"]["sha256"], "normal": maps["normal"]["sha256"],
                "roughness": maps["metallic_roughness"]["sha256"], "metalness": maps["metallic_roughness"]["sha256"]})
        else:
            row["views"].append("inspection-only")
        studio.append(row)
    rubric = {name: {"result": "pass", "note": "Component fixture review entry",
                     "images": [row["path"] for row in (studio if name in {"material-channels", "entity-silhouette-heading-scale"} else terrain)]}
              for name in RUBRIC}
    before = image("baseline-class-wall")
    comparison = {"before": before, "after": terrain[2]["path"], "baseline_source_sha": "1" * 40,
                  "disposition": "resolved", "camera": camera, "context": "same-camera-class-cut-wall"}
    receipt = envelope("candidate-art-rubric", reviewer="agent", method="fixed-view-rendered-candidate-review",
                       terrain=terrain, studio=studio, rubric=rubric, wall_comparison=comparison)

    def check():
        write(catalog, ART_REVIEW, receipt)
        obs, plan = observation(catalog, images | {ART_REVIEW})
        return check_art_review(catalog, {"w05-blender": obs}, {"w05-blender": plan}, content_id=CONTENT, source_sha=COMMIT)

    return receipt, check


def test_art_review_binds_all_original_terrain_and_asset_inputs(review):
    _, run = review
    proof = run()
    assert proof["status"] == "pass" and proof["scenes"] == 6 and proof["studio_assets"] == 2


@pytest.mark.parametrize(("change", "message"), [
    (lambda proof: proof["terrain"].pop(), "both AOIs"),
    (lambda proof: proof["terrain"][0].update(grid_sha256="8"*64), "frozen source"),
    (lambda proof: proof["studio"][0]["channels"].update(normal="8"*64), "PBR channels"),
    (lambda proof: proof["rubric"]["cut-walls"].update(result="unavailable"), "complete image scope"),
    (lambda proof: proof["wall_comparison"].update(after=proof["terrain"][0]["path"]), "before/after class"),
])
def test_art_review_rejects_rehashed_coverage_and_visual_summary_shortcuts(review, change, message):
    proof, run = review
    change(proof)
    with pytest.raises(ReleaseError, match=message):
        run()
