# Utility truck

I used the project reference image to generate the source with Tripo Studio P2.0 Smart Mesh. I generated a de-lit base color and PBR maps, then used Blender to set the measured meter dimensions, ground the pivot, and create three portable levels of detail.

The cab, bed, glass and tires retain distinct material response. The cab faces +Z in the portable coordinate system.

The Blender exports use 5,800 / 1,500 / 400 triangles across LOD 0, 1, and 2, with one shared 256 px atlas set containing base color, tangent-space normal, and packed roughness and metallic maps.

[Tripo Studio output terms](https://www.tripo3d.ai/terms)
