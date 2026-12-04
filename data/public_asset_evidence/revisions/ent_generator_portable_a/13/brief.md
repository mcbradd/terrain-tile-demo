# Portable generator

I used the project reference image to generate the source with Tripo Studio P2.0 Smart Mesh. I generated a de-lit base color and PBR maps, then used Blender to set the measured meter dimensions, ground the pivot, and create three portable levels of detail.

The muted enclosure and dark protective frame retain their separation at scene scale. The upper shell roughness was adjusted to reduce overhead glare.

The Blender exports use 6,500 / 1,500 / 400 triangles across LOD 0, 1, and 2, with one shared 256 px atlas set containing base color, tangent-space normal, and packed roughness and metallic maps.

[Tripo Studio output terms](https://www.tripo3d.ai/terms)

Revision 13 applies muted green enamel to the enclosure. The portable descriptor records triangle counts and payload sizes.
