"""Exact overlay residual for a cell-centred triangulated source DEM.

The two surfaces are affine on each overlap polygon. Its vertices are either
source-grid samples, mesh vertices, or mesh-edge intersections with the source
grid's axis lines and fixed cell diagonals. Evaluating all three sets bounds the
vertical residual irrespective of where the edges fall between samples.
"""
from dataclasses import dataclass

import numpy as np

CHECKER_VERSION = "triangle-overlay-v1"
EPSILON = 1e-9
_POINTS_PER_BATCH = 200_000


def _cross(a, b):
    return a[..., 0] * b[..., 1] - a[..., 1] * b[..., 0]


@dataclass(frozen=True)
class SourceSurface:
    heights: np.ndarray
    x0: float
    z0: float
    cell: float
    diagonal: str = "ne-sw"

    def __post_init__(self):
        if (self.heights.ndim != 2 or min(self.heights.shape) < 2 or self.cell <= 0
                or self.diagonal not in ("ne-sw", "nw-se")):
            raise ValueError("Invalid source surface grid")

    def sample(self, x, z):
        """Interpolate canonical elevations. Ignore triangles containing NoData."""
        u, v = np.broadcast_arrays((np.asarray(x) - self.x0) / self.cell, (np.asarray(z) - self.z0) / self.cell)
        if (np.any(u < -EPSILON) or np.any(v < -EPSILON)
                or np.any(u > self.heights.shape[1] - 1 + EPSILON)
                or np.any(v > self.heights.shape[0] - 1 + EPSILON)):
            raise ValueError("Surface point outside source grid/apron")
        cols = np.clip(np.floor(u + EPSILON).astype(np.intp), 0, self.heights.shape[1] - 2)
        rows = np.clip(np.floor(v + EPSILON).astype(np.intp), 0, self.heights.shape[0] - 2)
        out = self._cell(u, v, cols, rows)
        missing = np.isnan(out)
        if np.any(missing):
            # On a cell boundary the first chosen triangle may be NoData,
            # while its neighbour has a valid closed boundary at the same point.
            unresolved = np.flatnonzero(missing)
            for dc, dr in ((-1, 0), (0, -1), (-1, -1)):
                cc = np.maximum(0, cols.flat[unresolved] + dc)
                rr = np.maximum(0, rows.flat[unresolved] + dr)
                vals = self._cell(u.flat[unresolved], v.flat[unresolved], cc, rr)
                keep = np.isfinite(vals)
                out.flat[unresolved[keep]] = vals[keep]
                unresolved = unresolved[~keep]
                if not len(unresolved):
                    break
        return out

    def _cell(self, u, v, cols, rows):
        x, z = u - cols, v - rows
        ha = self.heights[rows, cols].astype(np.float64)
        hb = self.heights[rows, cols + 1].astype(np.float64)
        hc = self.heights[rows + 1, cols].astype(np.float64)
        hd = self.heights[rows + 1, cols + 1].astype(np.float64)
        if self.diagonal == "ne-sw":
            side = x + z - 1
            a = ha + x * (hb - ha) + z * (hc - ha)
            b = hd + (1 - x) * (hc - hd) + (1 - z) * (hb - hd)
        else:
            side = z - x
            a = ha + x * (hb - ha) + z * (hd - hb)
            b = ha + x * (hd - hc) + z * (hc - ha)
        a = np.where(side <= EPSILON, a, np.nan)
        b = np.where(side >= -EPSILON, b, np.nan)
        val = np.where(np.isfinite(a), a, b)
        inside = (x >= -EPSILON) & (z >= -EPSILON) & (x <= 1 + EPSILON) & (z <= 1 + EPSILON)
        return np.asarray(np.where(inside, val, np.nan))

    def grid_lines(self):
        """Axes and diagonals of all source triangles in normalized source units."""
        return (
            ((1, 0), self.x0), ((0, 1), self.z0),
            ((1, 1), self.x0 + self.z0) if self.diagonal == "ne-sw" else ((1, -1), self.x0 - self.z0),
        )


@dataclass(frozen=True)
class Residual:
    source_errors_m: np.ndarray
    max_edge_m: float
    max_vertex_m: float
    grid_count: int
    intersection_count: int
    triangle_errors_m: np.ndarray
    triangle_worst_xz: np.ndarray

    @property
    def max_m(self):
        return max(float(self.source_errors_m.max(initial=0)), self.max_edge_m, self.max_vertex_m)

    def summary(self):
        errors = self.source_errors_m
        return {
            "max_m": self.max_m,
            "source_p95_m": float(np.percentile(errors, 95)) if len(errors) else None,
            "source_rms_m": float(np.sqrt(np.mean(errors ** 2))) if len(errors) else None,
            "valid_source_points": len(errors),
            "nodata_source_points": self.grid_count - len(errors),
            "valid_edge_intersections": self.intersection_count,
            "max_edge_m": self.max_edge_m,
            "max_vertex_m": self.max_vertex_m,
        }


def surface_indices(positions, indices):
    triangles = np.asarray(indices).reshape(-1, 3).astype(np.intp)
    if np.any(triangles < 0) or np.any(triangles >= len(positions)) or not np.all(np.isfinite(positions)):
        raise ValueError("Invalid terrain mesh")
    xy = positions[triangles][:, :, (0, 2)].astype(np.float64)
    area = _cross(xy[:, 1] - xy[:, 0], xy[:, 2] - xy[:, 0])
    surface = triangles[area != 0]
    if not len(surface):
        raise ValueError("Mesh has no upper surface")
    if np.any(area > 0) and np.any(area < 0):
        raise ValueError("Surface winding is inconsistent")
    return surface


def _unique_edges(triangles):
    directed = triangles[:, ((0, 1), (1, 2), (2, 0))].reshape(-1, 2)
    undirected, inverse, counts = np.unique(np.sort(directed, axis=1), axis=0, return_inverse=True, return_counts=True)
    direction = np.where(directed[:, 0] < directed[:, 1], 1, -1)
    balance = np.zeros(len(counts), dtype=np.intp)
    np.add.at(balance, inverse, direction)
    return undirected, inverse.reshape(-1, 3), counts, balance


def _rectangle_coverage(positions, triangles, bounds, edges, counts, balance):
    """Positive oriented coverage with a singly wound rectangular boundary."""
    if np.any(counts > 2) or np.any(balance[counts == 2]):
        raise ValueError("Non-manifold or inconsistently joined upper surface")
    lo_x, lo_z, hi_x, hi_z = bounds
    xy = positions[triangles][:, :, (0, 2)].astype(np.float64)
    if (np.any(xy < (lo_x, lo_z)) or np.any(xy > (hi_x, hi_z))
            or not np.isclose(np.abs(_cross(xy[:, 1] - xy[:, 0], xy[:, 2] - xy[:, 0])).sum(),
                             2 * (hi_x - lo_x) * (hi_z - lo_z), rtol=0, atol=EPSILON)):
        raise ValueError("Upper surface does not cover the requested rectangle")
    # A consistently oriented planar chain with exactly one exterior boundary
    # has winding number one across its interior. Check the complete boundary,
    # in addition to the area, to reject compensating holes and overlaps.
    boundary = positions[edges[counts == 1]][:, :, (0, 2)]
    remaining = np.ones(len(boundary), dtype=bool)
    for axis, value, start, end in ((0, lo_x, lo_z, hi_z), (0, hi_x, lo_z, hi_z),
                                    (1, lo_z, lo_x, hi_x), (1, hi_z, lo_x, hi_x)):
        side = np.all(boundary[..., axis] == value, axis=1)
        intervals = np.sort(boundary[side, :, 1 - axis], axis=1)
        intervals = intervals[np.argsort(intervals[:, 0])]
        if (not len(intervals) or intervals[0, 0] != start or intervals[-1, 1] != end
                or np.any(intervals[:-1, 1] != intervals[1:, 0])):
            raise ValueError("Upper surface boundary has a gap or overlap")
        remaining &= ~side
    if np.any(remaining):
        raise ValueError("Upper surface contains an interior boundary")


def _max_and_location(maximum, where, owner, errors, coords):
    """Keep a deterministic witness for each maximum, even with repeated owners."""
    np.maximum.at(maximum, owner, errors)
    winner = errors == maximum[owner]
    first = np.full(len(maximum), len(owner), dtype=np.intp)
    np.minimum.at(first, owner[winner], np.flatnonzero(winner))
    found = first < len(owner)
    where[found] = coords[first[found]]


def _edge_errors(source, positions, edges):
    y0 = positions[edges[:, 0], 1].astype(np.float64)
    a = positions[edges[:, 0]][:, (0, 2)].astype(np.float64)
    delta = positions[edges[:, 1]][:, (0, 2)].astype(np.float64) - a
    dy = positions[edges[:, 1], 1].astype(np.float64) - y0
    edge_max = np.zeros(len(edges), dtype=np.float64)
    edge_where = a.copy()
    evaluated = 0
    for direction, offset in source.grid_lines():
        begin = (a @ direction - offset) / source.cell
        step = (delta @ direction) / source.cell
        end = begin + step
        lo = np.ceil(np.minimum(begin, end) - EPSILON).astype(np.intp)
        hi = np.floor(np.maximum(begin, end) + EPSILON).astype(np.intp)
        n = np.where(step == 0, 0, hi - lo + 1)
        keep = np.flatnonzero(n > 0)
        for group in np.array_split(keep, max(1, int(n[keep].sum() // _POINTS_PER_BATCH) + 1)):
            if not len(group):
                continue
            owner = np.repeat(group, n[group])
            first = np.repeat(np.cumsum(n[group]) - n[group], n[group])
            line = lo[owner] + np.arange(len(owner)) - first
            t = np.clip((line - begin[owner]) / step[owner], 0, 1)
            coords = a[owner] + t[:, None] * delta[owner]
            errors = np.abs(y0[owner] + t * dy[owner] - source.sample(coords[:, 0], coords[:, 1]))
            valid = np.isfinite(errors)
            evaluated += int(valid.sum())
            _max_and_location(edge_max, edge_where, owner[valid], errors[valid], coords[valid])
    return edge_max, edge_where, evaluated


def _source_errors(source, positions, triangles, bounds):
    """Rasterize every source-grid point into the covering upper triangles."""
    lo_x, lo_z, hi_x, hi_z = bounds
    lo = np.ceil((np.array([lo_x, lo_z]) - (source.x0, source.z0)) / source.cell - EPSILON).astype(np.intp)
    hi = np.floor((np.array([hi_x, hi_z]) - (source.x0, source.z0)) / source.cell + EPSILON).astype(np.intp)
    lo = np.maximum(lo, 0)
    hi = np.minimum(hi, np.array(source.heights.shape[::-1]) - 1)
    shape = np.maximum(0, hi - lo + 1)
    errors = np.full(tuple(shape[::-1]), -1.0)
    triangle_max = np.zeros(len(triangles))
    triangle_where = positions[triangles[:, 0]][:, (0, 2)].astype(np.float64)
    if not errors.size:
        return errors.ravel(), 0, triangle_max, triangle_where
    p = positions[triangles].astype(np.float64)
    xy = (p[:, :, (0, 2)] - (source.x0, source.z0)) / source.cell
    start = np.maximum(np.ceil(xy.min(axis=1) - EPSILON).astype(np.intp), lo)
    stop = np.minimum(np.floor(xy.max(axis=1) + EPSILON).astype(np.intp), hi)
    widths = np.maximum(0, stop - start + 1)
    sizes = widths.prod(axis=1)
    active = np.flatnonzero(sizes > 0)
    for group in np.array_split(active, max(1, int(sizes.sum() // _POINTS_PER_BATCH) + 1)):
        if not len(group):
            continue
        owner = np.repeat(group, sizes[group])
        first = np.repeat(np.cumsum(sizes[group]) - sizes[group], sizes[group])
        offsets = np.arange(len(owner)) - first
        cols = start[owner, 0] + offsets % widths[owner, 0]
        rows = start[owner, 1] + offsets // widths[owner, 0]
        a = xy[owner, 0]
        b = xy[owner, 1] - a
        c = xy[owner, 2] - a
        d = np.column_stack((cols, rows)) - a
        area = _cross(b, c)
        u, v = _cross(d, c) / area, _cross(b, d) / area
        source_y = source.heights[rows, cols]
        keep = (u >= -EPSILON) & (v >= -EPSILON) & (u + v <= 1 + EPSILON) & np.isfinite(source_y)
        y = p[owner, 0, 1] + u * (p[owner, 1, 1] - p[owner, 0, 1]) + v * (p[owner, 2, 1] - p[owner, 0, 1])
        residual = np.abs(y[keep] - source_y[keep])
        np.maximum.at(errors, (rows[keep] - lo[1], cols[keep] - lo[0]), residual)
        coords = np.column_stack((cols[keep], rows[keep])) * source.cell + (source.x0, source.z0)
        _max_and_location(triangle_max, triangle_where, owner[keep], residual, coords)
    valid = np.isfinite(source.heights[lo[1]:hi[1] + 1, lo[0]:hi[0] + 1])
    if np.any(errors[valid] < 0):
        raise ValueError("Upper surface omits valid full-resolution source points")
    return errors[valid], errors.size, triangle_max, triangle_where


def check(source, positions, indices, bounds):
    """Check the full source-grid/mesh triangle overlay on the closed rectangle."""
    triangles = surface_indices(positions, indices)
    edges, edge_owner, counts, balance = _unique_edges(triangles)
    _rectangle_coverage(positions, triangles, bounds, edges, counts, balance)
    source_errors, grid_count, tri_samples, tri_where = _source_errors(source, positions, triangles, bounds)
    vertex_idx = np.unique(triangles)
    pos = positions[vertex_idx]
    vertex_max = np.zeros(len(positions))
    errors = np.abs(pos[:, 1] - source.sample(pos[:, 0], pos[:, 2]))
    vertex_max[vertex_idx] = np.nan_to_num(errors)
    edge_max, edge_where, evaluated = _edge_errors(source, positions, edges)
    for values, ids, where in ((vertex_max, triangles, positions[:, (0, 2)]), (edge_max, edge_owner, edge_where)):
        worst = ids[np.arange(len(ids)), np.argmax(values[ids], axis=1)]
        upgrade = values[worst] > tri_samples
        tri_samples[upgrade] = values[worst[upgrade]]
        tri_where[upgrade] = where[worst[upgrade]]
    if not len(source_errors) and not evaluated and not np.any(np.isfinite(errors)):
        raise ValueError("No valid source points in the requested surface")
    return Residual(source_errors, float(edge_max.max(initial=0)), float(vertex_max.max(initial=0)),
                    grid_count, evaluated, tri_samples, tri_where)


def mesh_height_at(positions, indices, x, z):
    """Evaluate an exported upper surface at an in-bounds world coordinate."""
    t = positions[surface_indices(positions, indices)].astype(np.float64)
    a = t[:, 0][:, (0, 2)]
    b = t[:, 1][:, (0, 2)] - a
    c = t[:, 2][:, (0, 2)] - a
    d = (x, z) - a
    area = _cross(b, c)
    u, v = _cross(d, c) / area, _cross(b, d) / area
    hit = np.flatnonzero((u >= -EPSILON) & (v >= -EPSILON) & (u + v <= 1 + EPSILON))
    if not len(hit):
        raise ValueError("Point not covered by the terrain mesh")
    i = hit[0]
    a, b, c = t[i, :, 1]
    return float(a + u[i] * (b - a) + v[i] * (c - a))
