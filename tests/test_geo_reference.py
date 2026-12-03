"""Check browser MGRS against the pinned NGA GEOTRANS-derived mgrs package.

The browser implementation does not use this package. Decode its actual output
back to the centre of each one-metre cell; tolerance is two metres, not DEM accuracy.
"""
import json
import math
from pathlib import Path
import subprocess

import mgrs
import pytest

from tilepipe import config, geo

ROOT = Path(__file__).resolve().parents[1]


def test_browser_mgrs_against_independent_reference():
    authority = mgrs.MGRS()
    rows = []
    for aoi in config.load_aois(ROOT):
        geometry = geo.tile_geometry(config.load_aoi(ROOT, aoi))
        zone = geometry['zone']
        for x, z in [(0, 0), (10240, 0), (0, 10240), (10240, 10240), (5120, 5120)]:
            east, north = geometry['E0'] + x + .25, geometry['N_top'] - z + .75
            expected = authority.UTMToMGRS(zone, 'N', east, north, MGRSPrecision=5)
            rows.append({'tile': {'crs': {'zone': zone, 'epsg': 32600 + zone},
                                  'mgrs': {'gzd': expected[:3]}},
                         'east': east, 'north': north, 'expected': expected})
        # Both sides of a 100 km lettering boundary in this zone/band.
        for east in [599999.75, 600000.25]:
            north = geometry['N0'] + 5120.25
            expected = authority.UTMToMGRS(zone, 'N', east, north, MGRSPrecision=5)
            rows.append({'tile': {'crs': {'zone': zone, 'epsg': 32600 + zone},
                                  'mgrs': {'gzd': expected[:3]}},
                         'east': east, 'north': north, 'expected': expected})
    script = """
      import {mgrsOf} from './viewer/src/geo.js';
      let input=''; for await(const chunk of process.stdin) input+=chunk;
      console.log(JSON.stringify(JSON.parse(input).map(r=>mgrsOf(r.tile,r.east,r.north))));
    """
    result = subprocess.run(['node', '--input-type=module', '-e', script], cwd=ROOT,
                            input=json.dumps(rows), capture_output=True, text=True, timeout=30, check=True)
    outputs = json.loads(result.stdout)
    assert len(outputs) == len(rows)
    for row, actual in zip(rows, outputs):
        assert actual == row['expected']
        zone, hemisphere, east, north = authority.MGRSToUTM(actual)
        assert zone == row['tile']['crs']['zone'] and hemisphere == 'N'
        assert math.hypot(east - row['east'], north - row['north']) <= 2


@pytest.mark.parametrize('change', ["tile.crs.zone=10", "tile.crs.epsg=32610", "tile.mgrs.gzd='11I'"])
def test_browser_rejects_inconsistent_coordinate_context(change):
    script = f"""
      import {{mgrsOf}} from './viewer/src/geo.js';
      import assert from 'node:assert/strict';
      const tile={{crs:{{zone:11,epsg:32611}},mgrs:{{gzd:'11S'}}}};
      {change}; assert.throws(()=>mgrsOf(tile,550000,3680000), /context/);
    """
    subprocess.run(['node', '--input-type=module', '-e', script], cwd=ROOT,
                   capture_output=True, text=True, timeout=30, check=True)
