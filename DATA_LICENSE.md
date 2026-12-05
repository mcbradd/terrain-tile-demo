# Data and asset licenses

## Elevation data

`data/source/` holds a crop of the USGS 3D Elevation Program (3DEP) 1/3 arc-second DEM.

Credit: Elevation: U.S. Geological Survey, 3D Elevation Program, 1/3 arc-second DEM. Public domain.

All 3DEP products are in the public domain. Source URLs, retrieval time, and checksums for each crop are recorded in the `.json` file next to it.

## Stream lines

`data/source/<aoi>_streams.geojson` holds U.S. Geological Survey National Hydrography Dataset flowlines for each
tile's source window. Credit: Streams: U.S. Geological Survey, National Hydrography Dataset. Public domain. The query
URL, retrieval time, and checksum are recorded in the `.json` file next to it.

## Aerial imagery and travel routes

The map layers use public domain USDA National Agriculture Imagery Program (NAIP) aerial photography and U.S. Geological Survey (USGS) National Transportation Dataset records. The source records link the [NAIP catalog](https://catalog.data.gov/dataset/national-agriculture-imagery-program-naip-imagery), the [USGS transportation catalog](https://data.usgs.gov/datacatalog/data/USGS%3Aad3d631d-f51f-4b6a-91a3-e617d6a58b4e), and the [U.S. public domain notice](https://www.usa.gov/publicdomain/label/1.0/). Each pinned source file has its request URLs, attribution, acquisition dates when available, bounds, CRS, and SHA-256 in the adjacent `data/source/*.provenance.json` file. The imagery is aerial photography, not satellite imagery. Its native sampling is 0.6 m; its pinned source grid is 2048 by 2048 at 5 m per pixel, and the displayed texture is 1024 by 1024 at 10 m per pixel. Sampling and display resolution do not establish positional accuracy.

The transportation layer contains records intersecting each terrain square. Roads and trails are present; the queried source has no railway records in either square. Coverage and positional accuracy vary. These records do not establish public access, trail conditions, or current closures. The emitted cropped feature counts are listed in [provenance](docs/PROVENANCE.md).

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
