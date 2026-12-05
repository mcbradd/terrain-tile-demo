"""Publish byte-identical Studio downloads and bounded laptop scene aliases."""
import hashlib
import json
import shutil
import struct
from pathlib import Path

from tilepipe import config, glb, scene_texture_alias

LAPTOP = "integrated_laptop"
ALIAS_DESCRIPTOR = "entity-scene-lod1.json"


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


def _scene_alias(path: Path, document: dict) -> dict | None:
    lod = document["lods"][1]
    atlas = lod["material"]["atlas"]
    if max(atlas["width"], atlas["height"]) <= scene_texture_alias.MAX_DIMENSION:
        return None
    original = path.parent / lod["file"]
    data = scene_texture_alias.build(original.read_bytes())
    measured = measure(data)
    measured.pop("original_export")
    alias = original.with_name(f"{original.stem}_scene.glb")
    alias.write_bytes(data)
    lods = [document["lods"][0], {**lod, **measured, "file": alias.name}, *document["lods"][2:]]
    descriptor = path.with_name(ALIAS_DESCRIPTOR)
    config.write_json(descriptor, {**document, "lods": lods})
    metadata = {"file": descriptor.name, "bytes": descriptor.stat().st_size,
                "sha256": digest(descriptor.read_bytes()), "source_sha256": lod["sha256"]}
    return {"descriptor": metadata, "lod": lods[1]}


def _layer_totals(tile: dict, folder: Path) -> tuple[int, int, int]:
    names = []
    gpu = added_samples = 0
    if scatter := tile.get("scatter"):
        names.append(scatter["mask"]["file"])
        names.extend(name for mesh in scatter["meshes"] for name in (mesh["file"], mesh["instances_file"]))
        gpu += scatter["mask"]["bytes"]
    if layers := tile.get("layers"):
        names.extend(layers[kind]["file"] for kind in ("streams", "track"))
        gpu += layers["overlay"]["bytes"]
        added_samples += 1
    if map_context := tile.get("map_context"):
        names.extend(map_context[kind]["url"] for kind in ("imagery", "travel"))
        image = map_context["imagery"]
        if layers:
            overlay = layers["overlay"]
            gpu -= overlay["bytes"]
            width, height = overlay["width"], overlay["height"]
        else:
            width = height = tile["cells"]
        gpu += 4 * image["width"] * image["height"] + 4 * width * height
        added_samples = 2  # imagery or class base, plus the shared coverage mask
    else:
        added_samples += int(bool(scatter))
    return sum((folder / name).stat().st_size for name in names), gpu, added_samples


def _publish_scene_budgets(root: Path, site: Path, tiles: list[tuple[Path, dict]], aliases: dict) -> None:
    entities = site / "data" / "entities"
    profiles = config.load_profiles(root)
    entity_documents = {}
    for path, tile in tiles:
        folder = path.parent
        terrain_bytes = sum((folder / row["file"]).stat().st_size for row in tile["textures"])
        scene_bytes = (folder / tile["scene"]).stat().st_size
        layer_wire_bytes, layer_gpu_bytes, layer_samples = _layer_totals(tile, folder)
        fixed_bytes = {}
        for profile_name, profile in tile["profiles"].items():
            profile.pop("scene_entity_descriptors", None)
            n = profile["entity_lod"]
            gpu, wire = terrain_bytes, terrain_bytes + scene_bytes
            wire += sum((folder / batch["file"]).stat().st_size for batch in profile["batches"])
            selected = {}
            for entity in tile["entities"]:
                path_to_meta = entities / entity / "entity.json"
                if not path_to_meta.is_file():
                    continue  # A partial asset library is still a valid terrain site.
                if entity not in entity_documents:
                    entity_documents[entity] = json.loads(path_to_meta.read_bytes())
                if profile_name == LAPTOP and n == 1 and entity in aliases:
                    alias = aliases[entity]
                    selected[entity] = alias["descriptor"]
                    lod = alias["lod"]
                    wire += alias["descriptor"]["bytes"]
                else:
                    lod = entity_documents[entity]["lods"][n]
                    wire += path_to_meta.stat().st_size
                model = path_to_meta.parent / lod["file"]
                if lod["bytes"] != model.stat().st_size:
                    raise config.RuleFailure(f"Published scene size does not match {model.name}")
                wire += lod["bytes"]
                gpu += lod["texture_bytes"]
            if selected:
                profile["scene_entity_descriptors"] = selected
            profile["texture_bytes"] = gpu
            fixed_bytes[profile_name] = wire

        size = 0
        for _ in range(8):
            for profile_name, profile in tile["profiles"].items():
                profile["web_payload_bytes"] = fixed_bytes[profile_name] + size
            payload = config.dumps_json(tile).encode("utf-8")
            if size == len(payload):
                break
            size = len(payload)
        else:
            raise config.RuleFailure("Published tile.json size did not converge")

        for profile_name, profile in tile["profiles"].items():
            budget = profiles[profile_name]["budget"]
            checks = {
                "web_payload_bytes_max": profile["web_payload_bytes"] + layer_wire_bytes,
                "texture_bytes_max": profile["texture_bytes"] + layer_gpu_bytes,
                "terrain_tex_samples_max": profile["terrain_tex_samples"] + layer_samples,
            }
            for key, value in checks.items():
                if value > budget[key]:
                    raise config.RuleFailure(f"{path.parent.name}/{profile_name} published {key}: {value} > {budget[key]}")
        config.check_schema(tile, "tile", "published tile.json")
        path.write_bytes(payload)


def publish(root: Path, site: Path):
    source = root / 'assets/tripo'
    receipt = source / 'exports.json'
    if not receipt.exists() or not (site / 'data/entities/library.json').exists():
        return
    library_path = site / 'data/entities/library.json'
    library = json.loads(library_path.read_bytes())
    revisions_path = site / 'data/entities/revisions.json'
    revisions = json.loads(revisions_path.read_bytes()) if revisions_path.exists() else None
    tiles = [(path, json.loads(path.read_bytes())) for path in sorted((site / 'data').glob('*/tile.json'))]
    laptop_entities = {entity for _, tile in tiles for entity in tile["entities"]
                       if tile["profiles"].get(LAPTOP, {}).get("entity_lod") == 1}
    aliases = {}
    original_limit = config.load_entity_lods(root)['lod'][0]['tris_max']
    for export in json.loads(receipt.read_bytes())['exports']:
        data = (source / export['file']).read_bytes()
        assert digest(data) == export['sha256'], 'Original Tripo export changed'
        folder = site / 'data/entities' / export['id']
        path = folder / 'entity.json'
        doc = json.loads(path.read_bytes())
        old = doc['lods'][0].copy()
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
        if export["id"] in laptop_entities:
            alias = _scene_alias(path, doc)
            if alias is not None:
                aliases[export["id"]] = alias
    library_path.write_text(json.dumps(library, indent=2)+'\n', encoding='utf-8', newline='\n')
    from tilepipe.library import catalog_html
    (site / 'library').mkdir(exist_ok=True)
    (site / 'library/catalog.html').write_text(catalog_html(library), encoding='utf-8', newline='\n')
    if revisions:
        revisions_path.write_text(json.dumps(revisions, indent=2)+'\n', encoding='utf-8', newline='\n')
    if tiles:
        _publish_scene_budgets(root, site, tiles, aliases)
    (site / 'data/entities/tripo-originals.json').write_text(receipt.read_text(), encoding='utf-8', newline='\n')


if __name__ == '__main__':
    import sys
    publish(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
