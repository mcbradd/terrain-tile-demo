# Shade canopy

I used the project reference image to generate the source with Tripo Studio P2.0 Smart Mesh. I generated a de-lit base color and PBR maps, then used Blender to set the measured meter dimensions, ground the pivot, and create three portable levels of detail.

The canvas and metal frame use distinct material response. The mobile mesh keeps all four legs with reduced roof tessellation.

The Blender exports use 2,600 / 1,300 / 399 triangles across LOD 0, 1, and 2, with one shared 256 px atlas set containing base color, tangent-space normal, and packed roughness and metallic maps.

[Tripo Studio output terms](https://www.tripo3d.ai/terms)
