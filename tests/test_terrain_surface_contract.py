"""Analytic source-surface and exact intersection checks."""
import numpy as np
import pytest

from tilepipe.terrain_refinement import AdaptiveChunk
from tilepipe.terrain_surface import SourceSurface, check, mesh_height_at


def patch(elevations, span, diagonal="ne-sw"):
    pos = np.array([(0, elevations[0], 0), (span, elevations[1], 0),
                    (0, elevations[2], span), (span, elevations[3], span)], dtype=np.float32)
    tris = np.array([(0, 2, 1), (1, 2, 3)] if diagonal == "ne-sw" else [(0, 3, 1), (0, 2, 3)])
    return pos, tris


def test_opposing_diagonals_need_edge_intersection_to_detect_the_ridge():
    grid = SourceSurface(np.array([[0.0, 2.0], [2.0, 0.0]]), 0, 0, 1)
    # Source centres and mesh vertices agree, but the diagonals cross at
    # (1/2, 1/2), where the reference is 2 m and the other surface is 0 m.
    result = check(grid, *patch((0, 2, 2, 0), 1, "nw-se"), (0, 0, 1, 1))
    assert result.max_vertex_m == 0
    assert np.all(result.source_errors_m == 0)
    assert result.max_m == result.max_edge_m == 2
    assert np.all(result.triangle_worst_xz == (0.5, 0.5))
    reversed_source = SourceSurface(grid.heights, 0, 0, 1, "nw-se")
    assert check(reversed_source, *patch((0, 2, 2, 0), 1), (0, 0, 1, 1)).max_m == 2


def test_source_impulse_is_visible_between_simplified_vertices():
    heights = np.zeros((3, 3))
    heights[1, 1] = 5
    grid = SourceSurface(heights, 0, 0, 1)
    result = check(grid, *patch((0, 0, 0, 0), 2), (0, 0, 2, 2))
    assert result.max_vertex_m == 0
    assert len(result.source_errors_m) == 9
    assert result.max_m == 5


def test_planar_clipped_bounds_and_source_nodata_triangle():
    z, x = np.mgrid[-1:4, -1:4]
    plane = SourceSurface(2.0 * x + 3.0 * z + 20, -1, -1, 1)
    pos, faces = patch((20, 24, 26, 30), 2)
    result = check(plane, pos, faces, (0, 0, 2, 2))
    assert result.max_m == 0 and result.grid_count == 9
    assert mesh_height_at(pos, faces, 0.5, 1.5) == 25.5

    nodata = SourceSurface(np.array([[np.nan, 0.0], [0.0, 0.0]]), 0, 0, 1)
    assert np.isnan(nodata.sample(0.25, 0.25))
    assert nodata.sample(0.5, 0.5) == nodata.sample(0.75, 0.75) == 0
    result = check(nodata, *patch((0, 0, 0, 0), 1), (0, 0, 1, 1))
    assert result.grid_count == 4 and len(result.source_errors_m) == 3
    assert result.max_m == 0


def test_overlay_rejects_holes_and_misoriented_faces():
    grid = SourceSurface(np.ones((2, 2)), 0, 0, 1)
    pos, tris = patch((1, 1, 1, 1), 1)
    with pytest.raises(ValueError, match="cover"):
        check(grid, pos, tris[:1], (0, 0, 1, 1))
    tris[1] = tris[1, ::-1]
    with pytest.raises(ValueError, match="winding"):
        check(grid, pos, tris, (0, 0, 1, 1))


def test_adaptive_meshes_share_exact_world_edge_at_different_lods():
    z, x = np.mgrid[-1:10, -1:18]
    grid = SourceSurface(20.0 * np.cos(x) * np.sin(z), -1, -1, 1)
    outer = (True, False, False, True)
    west = AdaptiveChunk(grid, (0, 0, 8, 8), outer, -120)
    east = AdaptiveChunk(grid, (8, 0, 16, 8), (True, True, False, False), -120)
    m1, m2 = west.build(5), east.build(7)
    assert m1.residual.max_m <= 5 and m2.residual.max_m <= 7
    assert m1.edge_digests[1] == m2.edge_digests[3]
    assert m1.tris_skirt == 2 * (m1.edge_counts[0] + m1.edge_counts[3] - 2)
    other = west.build(5)
    assert other.positions.tobytes() == m1.positions.tobytes()
    assert other.indices.tobytes() == m1.indices.tobytes()
