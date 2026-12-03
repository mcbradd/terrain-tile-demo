using System;
using UnityEngine;

namespace TerrainCompanion
{
    public static class TerrainSpace
    {
        // glTFast applies this reflection to imported mesh vertices and reverses winding.
        // Use it for source metadata and points only. Never reflect an imported mesh again.
        public static Vector3 FromSource(Vector3 source) => new(-source.x, source.y, source.z);
        public static Vector3 IntoSource(Vector3 unity) => new(-unity.x, unity.y, unity.z);

        // glTFast 6.21 negates tangent Z. Correct the tangent to the reflected
        // source axes and preserve the source normal map's Y direction.
        public static Vector4 ImportedTangent(Vector4 vertex) => new(-vertex.x, vertex.y, -vertex.z, -vertex.w);

        public static Vector3 TablePoint(Vector3 source, float extent, float minimum, float scale, float exaggeration)
        {
            if (!(scale > 0) || !(exaggeration > 0)) throw new ArgumentException("Invalid tabletop scale");
            return new Vector3(extent * 0.5f - source.x, (source.y - minimum) * exaggeration,
                source.z - extent * 0.5f) / scale + Vector3.up * 0.01f;
        }

        public static Quaternion Heading(float degreesClockwiseFromNorth) =>
            Quaternion.Euler(0, 180 + degreesClockwiseFromNorth, 0);

        public static ushort PackedHeight(byte high, byte low) => (ushort)((high << 8) | low);
        public static float HeightMetres(ushort packed, float min, float max) => min + (max - min) * (packed / 65535f);

        public static byte ClassAt(byte[] rowMajor, int width, int height, int x, int z)
        {
            if (rowMajor.Length != width * height || x < 0 || z < 0 || x >= width || z >= height)
                throw new ArgumentException("Incorrect canonical class grid or coordinates");
            return rowMajor[z * width + x];
        }
    }
}
