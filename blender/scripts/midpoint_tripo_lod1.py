"""Derive publication LOD1s from the exact original Tripo LOD0 GLBs."""
import hashlib
import json
from pathlib import Path
import sys

import bpy

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).parent))
from midpoint_lod1 import rebuild, tris, pipeline
from tilepipe.glb import parse_glb


def measure(data):
    doc, _ = parse_glb(data)
    primitive, = doc['meshes'][0]['primitives']
    return {'tris': doc['accessors'][primitive['indices']]['count'] // 3,
            'sha256': hashlib.sha256(data).hexdigest()}


def main():
    receipt_path = ROOT / 'assets/tripo/exports.json'
    receipt = json.loads(receipt_path.read_text())
    output = ROOT / 'assets/tripo/lod1'
    output.mkdir(exist_ok=True)
    report = []
    generator_lod2 = '--generator-lod2' in sys.argv
    level = 2 if generator_lod2 else 1
    if generator_lod2:
        output = ROOT / 'assets/tripo/lod2'
        output.mkdir(exist_ok=True)
    for entry in receipt['exports']:
        if generator_lod2 and entry['id'] != 'ent_generator_portable_a':
            continue
        bpy.ops.wm.read_factory_settings(use_empty=True)
        source_path = ROOT / 'assets/tripo' / entry['file']
        assert hashlib.sha256(source_path.read_bytes()).hexdigest() == entry['sha256']
        bpy.ops.import_scene.gltf(filepath=str(source_path))
        if generator_lod2:
            # Keep the low-detail atlas at its established 256-pixel budget.
            for image in bpy.data.images:
                if image.type == 'IMAGE' and max(image.size) > 256:
                    image.scale(256, 256)
                    image.pack()
        source, = [o for o in bpy.context.scene.objects if o.type == 'MESH']
        descriptor = json.loads((ROOT / 'assets/entities' / entry['id'] / 'export/entity.json').read_text())
        count0 = measure(source_path.read_bytes())['tris']
        count2 = descriptor['lods'][2]['tris']
        target = count2 if generator_lod2 else (count0 + count2) // 2
        collection = source.users_collection[0]
        mesh = rebuild(source, target, collection)
        reduced = bpy.data.objects.new(entry['id'] + f'_LOD{level}', mesh)
        collection.objects.link(reduced)
        reduced.matrix_world = source.matrix_world.copy()
        bpy.context.view_layer.update()
        destination = output / (entry['id'] + f'_LOD{level}.glb')
        pipeline._export_glb(reduced, destination, textured=True)
        pipeline.repair_zero_tangents(destination)
        info = measure(destination.read_bytes())
        assert info['tris'] == tris(mesh)
        assert target - 1 <= info['tris'] <= target
        derived = {'n': level, 'file': destination.relative_to(ROOT).as_posix(),
                   'sha256': info['sha256'], 'source_sha256': entry['sha256'],
                   'midpoint_target': (count0 + count2) / 2,
                   'tris': info['tris'], 'from_original_lod0': True}
        if generator_lod2:
            derived.pop('midpoint_target')
            assert info['tris'] == count2
        rows = [r for r in entry.get('derived_lods', []) if r['n'] != level]
        entry['derived_lods'] = sorted([*rows, derived], key=lambda r: r['n'])
        report.append({'id':entry['id'], 'lod0':count0, 'lod1':info['tris'], 'lod2':count2})
        print('PUBLISHED_MIDPOINT',report[-1],flush=True)
    receipt_path.write_text(json.dumps(receipt,indent=2)+'\n',newline='\n')
    (ROOT / 'build/lod1-published-midpoints.json').write_text(json.dumps(report,indent=2)+'\n')


if __name__ == '__main__':
    main()
