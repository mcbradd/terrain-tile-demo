# Portable generator

A generic civilian generator for an outdoor work site. The tubular frame, wheel pair and front control panel establish the silhouette. Pale coated steel, a muted green-gray cage, dark rubber and orange service controls distinguish the movable parts from the enclosure without logos or lettering.

The model is approximately 0.72 × 0.90 × 0.86 m in Blender X, Y and Z. The pivot is at the center of the ground footprint. Blender uses −Y forward and +Z up. The GLB uses +Z forward and +Y up. The tabletop footprint uses the same 25 mm largest-dimension token scale as the existing scene entities.

The packed 256 × 256 atlas uses a shared UV layout for the sRGB base color and linear OpenGL tangent normal and metallic/roughness PNGs. Roughness is in green, metallic is in blue. The atlas gives the larger enclosure faces roughly 70–120 texels per metre, with padding around each material region. Coated panels have firm reflected highlights, rubber has a broader rough response and the exposed hardware has higher metallic response.

The high-detail reference preserves small fasteners and vent geometry. LOD 0 keeps the controls and pronounced hardware, LOD 1 reduces fittings and bevels, and LOD 2 keeps the enclosure, wheels and cage. The existing LOD limits are 7,000, 1,500 and 400 triangles. Each GLB has one indexed primitive and one material. The three atlas maps estimate 1,048,572 bytes per loaded LOD with full mips in RGBA8. Load one instance per scene. Source, map and encoded export identities are recorded in the deliverable descriptor.

Revision 8 keeps the original geometry and textures. The atlas uses 256 × 256 px per map against the profiles’ 2,048 px maximum dimension. The exact encoded download limits for these three GLBs are 243,116 bytes for LOD 0, 102,300 bytes for LOD 1 and 67,156 bytes for LOD 2. The studio checks each file against its declared size and SHA-256. Encoded file size is separate from the mip-inclusive residency estimate above.

Revision finish: muted green enamel on the enclosure.
