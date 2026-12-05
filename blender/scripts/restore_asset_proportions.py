"""Restore authored LOD proportions from the retained original geometry.

Run once in Blender on the pre-correction sources; original Tripo GLBs are read-only.
"""
import hashlib
import json
import math
from pathlib import Path
import re
import sys
import tomllib

import bpy
import bmesh
from mathutils import Matrix, Vector
ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/'blender'), str(ROOT/'src')]
from tilepipe_tools import pipeline, rules
sys.path.insert(0,str(Path(__file__).parent))
from midpoint_tripo_lod1 import repair_zero_tangents


def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    receipt_path = ROOT/'assets/tripo/proportions.json'
    if receipt_path.exists() and '--resume' not in sys.argv:
        raise RuntimeError('Correction already recorded; use --resume only for missing assets')
    exports_path = ROOT/'assets/tripo/exports.json'
    exports = json.loads(exports_path.read_text())
    entries = list(exports['exports'])
    entries.append({'id':'ent_scan_avocado_a','file':'Avocado_reference.glb',
                    'sha256':'f0a6387f0398c5c35ffa6097ba968df9015817ce3d4b01030d0ac76689082739'})
    receipt = json.loads(receipt_path.read_text())['assets'] if receipt_path.exists() else []
    for entry in entries:
        ident = entry['id']
        if any(r['id']==ident for r in receipt):
            continue
        original = ROOT/'assets/tripo'/entry['file']
        assert sha(original) == entry['sha256']
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(original))
        imported, = [o for o in bpy.context.scene.objects if o.type == 'MESH']
        rotation=Matrix.Rotation(math.radians(entry.get('placement',{}).get('yaw_degrees',0)),4,'Z')
        points = [rotation @ imported.matrix_world @ v.co for v in imported.data.vertices]
        lo = Vector([min(v[i] for v in points) for i in range(3)])
        hi = Vector([max(v[i] for v in points) for i in range(3)])
        original_size = hi-lo  # Blender X width, Y depth, Z height
        folder = ROOT/'assets/entities'/ident
        descriptor = json.loads((folder/'export/entity.json').read_text())
        height = descriptor['bbox_m']['max'][1]-descriptor['bbox_m']['min'][1]
        uniform = .118124/max(original_size) if ident=='ent_scan_avocado_a' else height/original_size.z
        size = original_size * uniform
        target_lo = Vector((-size.x/2, -size.y/2, 0))
        target_hi = Vector((size.x/2, size.y/2, size.z))
        blend = folder/f'{ident}.blend'
        previous_sha = sha(blend)
        bpy.ops.wm.open_mainfile(filepath=str(blend))
        coll = bpy.data.collections[ident]
        before_lo, before_hi = (Vector(v) for v in rules.bounds(bpy.data.objects[f'{ident}_LOD0'].data))
        factors = [size[i]/(before_hi[i]-before_lo[i]) for i in range(3)]
        transform = Matrix.Translation(target_lo) @ Matrix.Diagonal((*factors,1)) @ Matrix.Translation(-before_lo)
        for n in range(3):
            mesh=bpy.data.objects[f'{ident}_LOD{n}'].data
            mesh.transform(transform)
            mesh.update()
            bm=bmesh.new()
            bm.from_mesh(mesh)
            bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
            bm.to_mesh(mesh)
            bm.free()
            mesh.update()
        settings_path=folder/'asset.json'
        settings=json.loads(settings_path.read_text())
        config_path=ROOT/'entity_lods.toml'
        config_text=config_path.read_text()
        config=tomllib.loads(config_text)
        revision=max(settings['revision'],*[int(v) for v in config.get('asset_budgets',{}).get(ident,{})],0)+1
        settings['revision']=revision
        if ident=='ent_scan_avocado_a':
            settings['provenance']['source']['scale']['audit']='The original generated proportions are preserved with one uniform scale, calibrated to a 0.118124 m largest dimension. Earlier independent-axis fitting has been undone in all three authored LODs.'
        settings_path.write_text(json.dumps(settings,indent=2)+'\n')
        counts=[lod['tris'] for lod in descriptor['lods']]
        section=f'[asset_budgets.{ident}]'
        budget=f'"{revision}" = {counts}'
        if section in config_text: config_text=config_text.replace(section,section+'\n'+budget)
        else: config_text+='\n'+section+'\n'+budget+'\n'
        config_text=re.sub(r'(\[library\.'+re.escape(ident)+r'\]\s+name = [^\n]+\s+version = )\d+',lambda m:m[1]+str(revision),config_text)
        config_path.write_text(config_text)
        checks=pipeline.gate(bpy.context.scene,coll,ROOT,f'entity:{ident}')
        failures=[r for r in checks if r['status']=='FAIL']
        assert not failures, failures
        bpy.context.preferences.filepaths.save_version=0
        bpy.ops.wm.save_as_mainfile(filepath=str(blend),relative_remap=False)
        path=pipeline.export_asset(coll,folder/'export',ROOT,blend)
        updated=json.loads(path.read_text())
        for lod in updated['lods']:
            output=folder/'export'/lod['file']
            repair_zero_tangents(output)
            lod.update(sha256=sha(output),bytes=output.stat().st_size)
        path.write_text(json.dumps(updated,indent=2,sort_keys=True)+'\n')
        assert [l['tris'] for l in updated['lods']]==counts
        for derived in entry.get('derived_lods',[]):
            if derived.get('from_original_lod0'): continue
            derived['sha256']=sha(ROOT/derived['file'])
        if ident!='ent_scan_avocado_a':
            # Fence and canopy previously took authored LOD2 implicitly.
            if not any(d['n']==2 for d in entry.get('derived_lods',[])):
                lod=updated['lods'][2]
                entry.setdefault('derived_lods',[]).append({'n':2,'file':f'assets/entities/{ident}/export/{lod["file"]}','sha256':lod['sha256']})
            entry['placement']={**entry.get('placement',{}),'yaw_degrees':entry.get('placement',{}).get('yaw_degrees',0),'uniform_scale_by_height':True}
        row={'id':ident,'original_file':entry['file'],'original_sha256':entry['sha256'],
             'source_blend_before_sha256':previous_sha,'source_blend_sha256':sha(blend),
             'original_dimensions':[original_size.x,original_size.z,original_size.y],
             'uniform_scale':uniform,'dimensions':[size.x,size.z,size.y],
             'authored_correction':[factors[0],factors[2],factors[1]],'native_gate':'pass'}
        receipt.append(row)
        print('PROPORTIONS',json.dumps(row),flush=True)
    exports_path.write_text(json.dumps(exports,indent=2)+'\n')
    receipt_path.write_text(json.dumps({'schema':1,'assets':receipt},indent=2)+'\n')

if __name__=='__main__': main()
