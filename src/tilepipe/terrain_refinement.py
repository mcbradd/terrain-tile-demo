"""Adaptive terrain meshes with an invariant chunk edge on every level."""
from dataclasses import dataclass
from hashlib import sha256

import numpy as np
from scipy.spatial import Delaunay

from tilepipe.terrain_surface import SourceSurface, check

GEOMETRY_VERSION = "edge-constrained-delaunay-v1"
LOD_LIMITS_M = (4.0, 5.7, 7.2, 8.8, 22.0)
EDGE_MIDPOINT_TOLERANCE_M = 1.0
APRON = 64
SOURCE_CELL_M = 10.0
MAX_PASSES = 25
SEED_INTERVAL = 32  # 160 m on the 5 m insertion lattice.


def prepared_surface(h_full):
    origin = (0.5 - APRON) * SOURCE_CELL_M
    return SourceSurface(h_full, origin, origin, SOURCE_CELL_M)


def bilinear_control_height(source, x, z):
    """Same source-bilinear control points as the encoded height sidecar."""
    u, v = (x - source.x0) / source.cell, (z - source.z0) / source.cell
    i, j = np.floor(u).astype(np.intp), np.floor(v).astype(np.intp)
    u, v = u - i, v - j
    a, b = source.heights[j, i].astype(np.float64), source.heights[j, i+1].astype(np.float64)
    c, d = source.heights[j+1, i].astype(np.float64), source.heights[j+1, i+1].astype(np.float64)
    return (a * (1-u) + b * u) * (1-v) + (c * (1-u) + d * u) * v


def _side_knots(authored, reference):
    """Keep every 10 m knot and any 5 m crossing needed by both neighbors."""
    midpoint_error = np.abs((authored[:-2:2] + authored[2::2]) * 0.5 - reference[1::2])
    include = np.ones(len(authored), dtype=bool)
    include[1::2] = midpoint_error > EDGE_MIDPOINT_TOLERANCE_M
    return np.flatnonzero(include).tolist()


@dataclass(frozen=True)
class AdaptiveMesh:
    positions: np.ndarray
    indices: np.ndarray
    surface_vertices: int
    tris_surface: int
    edge_counts: tuple
    edge_digests: tuple
    residual: object

    @property
    def tris_skirt(self):
        return len(self.indices) // 3 - self.tris_surface

    def metrics(self):
        return {
            "vertices": len(self.positions),
            "surface_vertices": self.surface_vertices,
            "tris_surface": self.tris_surface,
            "tris_skirt": self.tris_skirt,
            "tris": len(self.indices) // 3,
            "edge_counts": list(self.edge_counts),
            "edge_sha256": list(self.edge_digests),
            **self.residual.summary(),
        }


class AdaptiveChunk:
    """Residual-driven insertion with fixed seam vertices and an exact final check."""

    def __init__(self, source, bounds, outer_edges, plinth):
        self.source = source
        self.bounds = bounds
        self.outer_edges = outer_edges
        self.plinth = plinth
        self.step = source.cell * 0.5
        x0, z0, x1, z1 = bounds
        self.side = int((x1 - x0) / self.step)
        if (x1-x0 != z1-z0 or x1-x0 != self.side*self.step or self.side < 2
                or self.side & (self.side-1)):
            raise ValueError("Adaptive chunks require a power-of-two square insertion lattice")
        a = np.arange(self.side + 1) * self.step
        self.x, self.z = x0 + a, z0 + a
        self.reference = source.sample(self.x[None, :], self.z[:, None])
        self.controls = bilinear_control_height(source, self.x[None, :], self.z[:, None]).astype(np.float32)
        if not np.all(np.isfinite(self.controls)) or not np.all(np.isfinite(self.reference)):
            raise ValueError("Adaptive mesh inputs must pass the source NoData guard")
        n = self.side
        north = _side_knots(self.controls[0, :], self.reference[0, :])
        east = _side_knots(self.controls[:, n], self.reference[:, n])
        south = _side_knots(self.controls[n, :], self.reference[n, :])
        west = _side_knots(self.controls[:, 0], self.reference[:, 0])
        self.sides = ([(x, 0) for x in north], [(n, z) for z in east],
                      [(x, n) for x in reversed(south)], [(0, z) for z in reversed(west)])

    def _upper(self, selected):
        points = np.asarray(sorted(selected), dtype=np.intp)
        x, z = points.T
        triangulation = Delaunay(points)
        if len(triangulation.coplanar):
            raise ValueError("Triangulation omitted control points")
        # Store a stable clockwise triangle order starting at each minimum index.
        faces = triangulation.simplices[:, ::-1]
        rotation = np.argmin(faces, axis=1)
        faces = np.take_along_axis(faces, (rotation[:, None] + np.arange(3)) % 3, axis=1)
        faces = faces[np.lexsort(faces.T[::-1])]
        positions = np.column_stack((self.x[x], self.controls[z, x], self.z[z])).astype(np.float32)
        return points, positions, faces

    def _new_controls(self, witnesses, selected):
        lattice = (witnesses - (self.x[0], self.z[0])) / self.step
        nearest = np.rint(lattice).astype(np.intp).clip(1, self.side-1)
        new = set(map(tuple, nearest)) - selected
        if new:
            return new
        offsets = np.array(((1, 0), (-1, 0), (0, 1), (0, -1),
                            (1, 1), (1, -1), (-1, 1), (-1, -1)))
        nearby = (nearest[:, None, :] + offsets).clip(1, self.side-1).reshape(-1, 2)
        return set(map(tuple, nearby)) - selected

    def _walls(self, surface, index):
        vertices, tris, digests = [], [], []
        for edge, lower in zip(self.sides, self.outer_edges):
            upper = np.asarray([index[point] for point in edge])
            points = surface[upper]
            compare = points if edge[0] < edge[-1] else points[::-1]
            digests.append(sha256(compare.astype("<f4", copy=False).tobytes()).hexdigest())
            if not lower:
                continue   # Neighbours own matching upper edges, not overlapping internal walls.
            bot = np.arange(len(points)) + len(surface) + sum(len(v) for v in vertices)
            wall = points.copy()
            wall[:, 1] = self.plinth
            vertices.append(wall)
            tris.extend((upper[i], upper[i+1], bot[i], upper[i+1], bot[i+1], bot[i])
                        for i in range(len(upper) - 1))
        return vertices, tris, tuple(digests)

    def build(self, limit):
        """Add exact overlay error witnesses. Return the proven bound even if above the target."""
        selected = {point for side in self.sides for point in side}
        seed = range(SEED_INTERVAL, self.side, SEED_INTERVAL)
        selected.update((x, z) for x in seed for z in seed)
        for step in range(MAX_PASSES):
            points, pos, faces = self._upper(selected)
            result = check(self.source, pos, faces, self.bounds)
            if result.max_m <= limit or step == MAX_PASSES - 1:
                break
            new = self._new_controls(result.triangle_worst_xz[result.triangle_errors_m > limit], selected)
            if not new:
                break
            selected.update(new)
        index = {tuple(point): i for i, point in enumerate(points)}
        walls, wall_tris, digests = self._walls(pos, index)
        positions = np.concatenate([pos, *walls])
        idx = np.concatenate((faces.ravel(), np.asarray(wall_tris, dtype=np.intp).ravel()))
        dtype = np.uint16 if len(positions) <= 65535 else np.uint32
        return AdaptiveMesh(positions, idx.astype(dtype), len(pos), len(faces),
                            tuple(map(len, self.sides)), digests, result)
