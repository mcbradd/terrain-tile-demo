# Data and asset licenses

## Elevation data

`data/source/` holds a crop of the USGS 3D Elevation Program (3DEP) 1/3 arc-second DEM.

Credit: Elevation: U.S. Geological Survey, 3D Elevation Program, 1/3 arc-second DEM. Public domain.

All 3DEP products are in the public domain. Source URLs, retrieval time, and checksums for each crop are recorded in the `.json` file next to it.

## Stream lines

`data/source/<aoi>_streams.geojson` holds U.S. Geological Survey National Hydrography Dataset flowlines for each
tile's source window. Credit: Streams: U.S. Geological Survey, National Hydrography Dataset. Public domain. The query
URL, retrieval time, and checksum are recorded in the `.json` file next to it.

## Synthetic track

The moving track in the viewer is synthetic. The pipeline generates it from a fixed seed. It is not a recording
of a real trip, vehicle, or person, and it is covered by the repository's [MIT license](LICENSE).

## Entity tokens

The files in `assets/entities/` are placeholder tokens generated from primitives by `blender/scripts/make_entities.py`. They are covered by the repository's [MIT license](LICENSE).

## Generated outputs

Files produced by the pipeline from these inputs carry the license of their inputs.
