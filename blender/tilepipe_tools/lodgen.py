"""Automatic LOD generator (Deviation D-25): decimate LOD 0 to each LOD limit, then measure the geometric error.

`generate(coll, tris_max)` rebuilds `<entity>_LOD1` and `_LOD2` from `<entity>_LOD0` with a collapse Decimate.
LOD n gets at most min(tris_max[n], half the triangles of LOD n-1), so ENT-04 and ENT-05 hold by construction.
`error_m` is the two-sided vertex-to-surface distance the core rule ENTD-07 recomputes from the GLBs.
Imports: standard library, bpy, mathutils (SPEC 3.3 rule 6).
"""
import bpy
from mathutils.bvhtree import BVHTree

RATIO_STEP = 0.97   # ratio shrink per retry when Decimate lands above its target
TRIES = 40


def tris(me) -> int:
    me.calc_loop_triangles()
    return len(me.loop_triangles)


def targets(lod0_tris: int, tris_max: list[int]) -> list[int]:
    """Triangle target per LOD; LOD 0 keeps its own count."""
    out = [lod0_tris]
    for lim in tris_max[1:]:
        out.append(min(lim, out[-1] // 2))
    return out


def decimate(src, name: str, target: int, coll):
    """A new object `name` in `coll` whose mesh is `src` decimated to at most `target` triangles."""
    have = tris(src.data)
    ratio = target / have
    probe = bpy.data.objects.new(f"{name}_probe", src.data)
    coll.objects.link(probe)
    try:
        for _ in range(TRIES):
            mod = probe.modifiers.new("lodgen", "DECIMATE")
            mod.decimate_type, mod.ratio, mod.use_collapse_triangulate = "COLLAPSE", ratio, True
            bpy.context.view_layer.update()
            me = bpy.data.meshes.new_from_object(probe.evaluated_get(bpy.context.evaluated_depsgraph_get()))
            probe.modifiers.remove(mod)
            if tris(me) <= target:
                me.name = name
                obj = bpy.data.objects.new(name, me)
                coll.objects.link(obj)
                return obj
            bpy.data.meshes.remove(me)
            ratio *= RATIO_STEP
    finally:
        bpy.data.objects.remove(probe)
    raise RuntimeError(f"lodgen: {name} did not reach {target} triangles")


def generate(coll, tris_max: list[int], *, independent: bool = False) -> list[int]:
    """Replace LOD 1 and LOD 2 of `coll` with decimated copies of LOD 0. Returns triangles per LOD."""
    entity = coll.name
    src = bpy.data.objects[f"{entity}_LOD0"]
    for n in (1, 2):
        old = bpy.data.objects.get(f"{entity}_LOD{n}")
        if old is not None:
            me = old.data
            bpy.data.objects.remove(old)
            if me.users == 0:
                bpy.data.meshes.remove(me)
    want = targets(tris(src.data), tris_max)
    previous = tris(src.data)
    for n in (1, 2):
        target = min(tris_max[n], previous - 1) if independent else want[n]
        if target < 1:
            raise ValueError(f"{entity} has too few triangles to generate LOD {n}")
        generated = decimate(src, f"{entity}_LOD{n}", target, coll)
        previous = tris(generated.data)
    return [tris(bpy.data.objects[f"{entity}_LOD{n}"].data) for n in range(3)]


def _tree(me):
    co = [v.co.copy() for v in me.vertices]
    me.calc_loop_triangles()
    return co, BVHTree.FromPolygons(co, [tuple(t.vertices) for t in me.loop_triangles])


def error_m(lod0_me, lod_me) -> float:
    """Largest distance from either mesh's vertices to the other mesh's surface, in meters."""
    (a, ta), (b, tb) = _tree(lod0_me), _tree(lod_me)
    return max(max((tb.find_nearest(p)[3] for p in a), default=0.0),
               max((ta.find_nearest(p)[3] for p in b), default=0.0))
