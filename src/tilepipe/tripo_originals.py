"""Publish byte-identical Studio exports at LOD0; retain authored lower LODs.

The publication adapter measures the original files, without a Blender round trip.
Placement is a viewer transform; original geometry, UVs and textures stay intact.
"""
import hashlib
import json
import shutil
import struct
from pathlib import Path

from tilepipe import config, glb


def digest(data):
    return hashlib.sha256(data).hexdigest()


def image_size(data):
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return struct.unpack_from('>II', data, 16)
    if data[:2] != b'\xff\xd8':
        raise ValueError('Expected embedded PNG or JPEG')
    offset = 2
    while offset < len(data):
        if data[offset] != 255:
            raise ValueError('Invalid JPEG marker')
        while data[offset] == 255:
            offset += 1
        marker = data[offset]
        offset += 1
        length = struct.unpack_from('>H', data, offset)[0]
        if marker in (0xc0, 0xc1, 0xc2):
            height, width = struct.unpack_from('>HH', data, offset + 3)
            return width, height
        offset += length
    raise ValueError('Missing JPEG dimensions')


def measure(data):
    doc, binary = glb.parse_glb(data)
    assert len(doc['meshes']) == len(doc['materials']) == 1
    assert len(doc['meshes'][0]['primitives']) == 1
    prim = doc['meshes'][0]['primitives'][0]
    vertices = doc['accessors'][prim['attributes']['POSITION']]['count']
    tris = doc['accessors'][prim['indices']]['count'] // 3
    mat = doc['materials'][0]
    pbr = mat['pbrMetallicRoughness']
    maps, sizes, allocations = {}, set(), {}
    for role, ref in [('base_color', pbr['baseColorTexture']), ('normal', mat['normalTexture']),
                      ('metallic_roughness', pbr['metallicRoughnessTexture'])]:
        im = doc['images'][doc['textures'][ref['index']]['source']]
        assert 'uri' not in im
        view = doc['bufferViews'][im['bufferView']]
        start = view.get('byteOffset', 0)
        payload = binary[start:start + view['byteLength']]
        w, h = image_size(payload)
        sizes.add((w, h))
        pixels, x, y = 0, w, h
        while True:
            pixels += x * y
            if x == y == 1:
                break
            x, y = max(1, x // 2), max(1, y // 2)
        allocations[ref['index']] = pixels * 4
        maps[role] = {'sha256': digest(payload), 'mime': im['mimeType'],
                      'color_space': 'srgb' if role == 'base_color' else 'linear',
                      'channels': {'base_color':'rgba', 'normal':'rgb_tangent_xyz',
                                   'metallic_roughness':'g_roughness_b_metallic'}[role]}
    assert len(sizes) == 1
    w, h = sizes.pop()
    return {'vertices': vertices, 'tris': tris, 'bytes': len(data), 'sha256': digest(data),
            'materials': 1, 'primitives': 1, 'texture_bytes': sum(allocations.values()),
            'original_export': True,
            'material': {'model':'gltf_metallic_roughness', 'atlas':{'width':w,'height':h,'uv_set':0},
                         'maps':maps}}


def publish(root: Path, site: Path):
    source = root / 'assets/tripo'
    receipt = source / 'exports.json'
    if not receipt.exists() or not (site / 'data/entities/library.json').exists():
        return
    library_path = site / 'data/entities/library.json'
    library = json.loads(library_path.read_bytes())
    revisions_path = site / 'data/entities/revisions.json'
    revisions = json.loads(revisions_path.read_bytes()) if revisions_path.exists() else None
    changed = {}
    original_limit = config.load_entity_lods(root)['lod'][0]['tris_max']
    for export in json.loads(receipt.read_bytes())['exports']:
        data = (source / export['file']).read_bytes()
        assert digest(data) == export['sha256'], 'Original Tripo export changed'
        folder = site / 'data/entities' / export['id']
        path = folder / 'entity.json'
        doc = json.loads(path.read_bytes())
        old = doc['lods'][0].copy()
        old_lods = [item.copy() for item in doc['lods']]
        for derived in export.get('derived_lods', []):
            source_file = root / derived['file']
            assert digest(source_file.read_bytes()) == derived['sha256'], 'Recorded Blender LOD changed'
            n = derived['n']
            if derived.get('from_original_lod0'):
                assert derived['source_sha256'] == export['sha256'], 'LOD1 source changed'
                measured = measure(source_file.read_bytes())
                measured.pop('original_export')
                assert measured['tris'] == derived['tris']
                doc['lods'][n] = {**measured, 'n': n, 'file': source_file.name,
                                  'fit_to_bounds': True, 'source_sha256': export['sha256']}
                if 'placement' in export:
                    doc['lods'][n]['placement'] = export['placement']
            else:
                source_doc = json.loads((source_file.parent / 'entity.json').read_bytes())
                doc['lods'][n] = {**source_doc['lods'][n], 'material':source_doc['material']}
            shutil.copyfile(source_file, folder / doc['lods'][n]['file'])
        for reduced in doc['lods'][1:]:
            reduced.setdefault('material', doc['material'])
        lod = doc['lods'][0]
        lod.update(measure(data))
        if 'placement' in export:
            lod['placement'] = export['placement']
        doc['material'] = lod['material']
        assert lod['tris'] <= original_limit
        shutil.copyfile(source / export['file'], folder / lod['file'])
        source_label = export.get('source_file', export.get('job_id'))
        doc['lod0_source'] = {'kind':'original_tripo_export', 'source':source_label,
                              'sha256':export['sha256']}
        if not old.get('original_export') or old['sha256'] != export['sha256']:
            doc['revision'] += 1
        if revisions:
            historical = [r['revision'] for r in revisions['assets']
                          if r['id'] == export['id'] and not r.get('current')]
            doc['revision'] = max(doc['revision'], max(historical, default=0) + 1)
        doc['revision'] = max(doc['revision'], export.get('publication_revision', 1))
        brief = folder / doc['brief']['file']
        lod2_note = ("LOD2 is also reduced from the original LOD0." if any(
            row['n'] == 2 and row.get('from_original_lod0') for row in export.get('derived_lods', [])
        ) else "LOD2 retains its authored reduced export.")
        brief.write_text(f"# {export['id']}\n\nLOD0 is the original Tripo Studio PBR GLB, copied byte for byte. "
                         "Geometry, textures and UVs are unmodified. The viewer preserves original proportions with uniform scaling by height at load time. "
                         "LOD1 is reduced from this original LOD0 toward the midpoint triangle count between LOD0 and LOD2. "
                         f"Half-triangle targets round down. {lod2_note}\n\n"
                         f"Source: {source_label}. Original SHA-256: {export['sha256']}.\n", encoding='utf-8', newline='\n')
        doc['brief']['sha256'] = digest(brief.read_bytes())
        thumb = source / f"{export['id']}_thumb.png"
        if thumb.exists():
            shutil.copyfile(thumb, folder / doc['preview']['file'])
            doc['preview']['sha256'] = digest(thumb.read_bytes())
        path.write_text(json.dumps(doc, indent=2)+'\n', encoding='utf-8', newline='\n')
        entry = next(e for e in library['entities'] if e['id'] == export['id'])
        entry['version'] = doc['revision']
        entry['content_sha256'] = digest(path.read_bytes())
        entry['thumbnail_sha256'] = doc['preview']['sha256']
        entry['lods'][0].update({k:lod[k] for k in ('sha256','tris')})
        entry['lods'][0]['tris_max'] = original_limit
        for derived in export.get('derived_lods', []):
            if derived.get('from_original_lod0'):
                n = derived['n']
                entry['lods'][n].update({k: doc['lods'][n][k] for k in ('sha256', 'tris')})
                if n == 1:
                    entry['lods'][n]['tris_max'] = int(derived['midpoint_target'])
        # Historical Blender gates do not attest to the unchanged Studio export.
        entry['gates'] = {'source':'SKIP', 'deliverable':'SKIP'}
        for reduced in entry['lods'][1:]:
            reduced['error_m'] = reduced['error_px'] = None
        if revisions:
            row = next(r for r in revisions['assets'] if r['id'] == export['id'] and r.get('current'))
            row['revision'] = doc['revision']
            row['descriptor']['sha256'] = entry['content_sha256']
            row['digest'] = digest(json.dumps([entry['content_sha256'], *[l['sha256'] for l in doc['lods']]]).encode())
            row['lods'] = entry['lods']
            row['thumbnail']['sha256'] = entry['thumbnail_sha256']
            row['validation'] = {'status':'unavailable'}
            row['source_refs'] = [{'file':f"{export['id']}/{lod['file']}", 'sha256':export['sha256']}]
        changed[export['id']] = (old_lods, doc['lods'])
    library_path.write_text(json.dumps(library, indent=2)+'\n', encoding='utf-8', newline='\n')
    from tilepipe.library import catalog_html
    (site / 'library').mkdir(exist_ok=True)
    (site / 'library/catalog.html').write_text(catalog_html(library), encoding='utf-8', newline='\n')
    if revisions:
        revisions_path.write_text(json.dumps(revisions, indent=2)+'\n', encoding='utf-8', newline='\n')
    for path in (site / 'data').glob('*/tile.json'):
        tile = json.loads(path.read_bytes())
        for profile in tile['profiles'].values():
            if profile['entity_lod'] in (0, 1, 2):
                n = profile['entity_lod']
                active = [(changed[e][0][n], changed[e][1][n]) for e in tile['entities'] if e in changed]
                profile['texture_bytes'] += sum(new['texture_bytes']-old['texture_bytes'] for old,new in active)
                profile['web_payload_bytes'] += sum(new['bytes']-old['bytes'] for old,new in active)
        path.write_text(json.dumps(tile, indent=2)+'\n', encoding='utf-8', newline='\n')
    (site / 'data/entities/tripo-originals.json').write_text(receipt.read_text(), encoding='utf-8', newline='\n')


if __name__ == '__main__':
    import sys
    publish(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
