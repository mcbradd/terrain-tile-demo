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

The historical procedural tokens and the original portable-generator revisions and maps are covered by the repository's [MIT license](LICENSE). The seven Tripo-derived replacements are identified separately in their asset descriptors. Their use and distribution are subject to [Tripo Studio output terms](https://www.tripo3d.ai/terms) and applicable rights. No blanket MIT grant is asserted for those files.

## Photogrammetry scan

The original inspection-only 3D Avocado 001 scan and the revision 3 processed example retain ambientCG's CC0 1.0 attribution. The current inspection model was generated with Tripo Studio from a Blender render of that scan. Its separate Tripo output terms and the source archive attribution are recorded in its descriptor. [Publisher asset](https://ambientcg.com/view?id=3DAvocado001), [ambientCG license](https://docs.ambientcg.com/license/).

## Asset Studio lighting

I use two unmodified 1K Radiance HDR images for the Asset Studio lighting previews. Both are distributed under [Poly Haven’s CC0 license](https://polyhaven.com/license).

- `assets/studio/softbox.hdr` uses Sergej Majboroda’s neutral softbox studio. [Studio Small 08](https://polyhaven.com/a/studio_small_08)
- `assets/studio/daylight.hdr` uses Sergej Majboroda’s outdoor capture with Jarod Guest’s sky-only edit. [Overcast Soil (Pure Sky)](https://polyhaven.com/a/overcast_soil_puresky)

## Generated outputs

Files produced by the pipeline from these inputs carry the license of their inputs.
