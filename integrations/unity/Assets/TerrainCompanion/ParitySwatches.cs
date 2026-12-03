using System;
using System.Runtime.InteropServices;
using UnityEngine;

namespace TerrainCompanion
{
    public static class ParitySwatches
    {
        [Serializable]
        public sealed class Result
        {
            public string contract = "portable-linear-swatches-v1";
            public string variant = "PARITY_SWATCH";
            public bool passed;
            public int packedSamples;
            public int linearChannels;
            public double maxLinearError;
            public int[] rgba;
            public string failure;
        }

        private static readonly Color32[] Packed = {
            new(18, 52, 5, 33), new(222, 176, 2, 115),
            new(161, 70, 4, 203), new(73, 229, 1, 251),
        };
        private static readonly Color32[] Srgb = {
            new(12, 80, 204, 255), new(31, 180, 11, 255),
            new(203, 52, 97, 255), new(127, 91, 249, 255),
        };

#if UNITY_WEBGL && !UNITY_EDITOR
        [DllImport("__Internal")] private static extern void CompanionParity(string result);
#endif

        public static void Publish(Material fixture)
        {
            Result result;
            try { result = Measure(fixture); }
            catch (Exception error) { result = new Result { failure = error.GetType().Name }; }
#if UNITY_WEBGL && !UNITY_EDITOR
            CompanionParity(JsonUtility.ToJson(result));
#endif
        }

        private static Texture2D Texture(Color32[] values, bool linear)
        {
            var texture = new Texture2D(2, 2, TextureFormat.RGBA32, false, linear) {
                filterMode = FilterMode.Point, wrapMode = TextureWrapMode.Clamp,
            };
            texture.SetPixels32(values);
            texture.Apply();
            return texture;
        }

        private static Result Measure(Material fixture)
        {
            var source = Texture(Packed, true);
            var colors = Texture(Srgb, false);
            var readback = new Texture2D(2, 10, TextureFormat.RGBA32, false, true);
            var target = RenderTexture.GetTemporary(2, 10, 0, RenderTextureFormat.ARGB32, RenderTextureReadWrite.Linear);
            var prior = RenderTexture.active;
            try
            {
                fixture.SetTexture("_Source", source);
                fixture.SetTexture("_ColorSource", colors);
                Graphics.Blit(null, target, fixture);
                RenderTexture.active = target;
                readback.ReadPixels(new Rect(0, 0, 2, 10), 0, 0, false);
                return Compare(readback.GetPixels32());
            }
            finally
            {
                RenderTexture.active = prior;
                RenderTexture.ReleaseTemporary(target);
                UnityEngine.Object.Destroy(readback);
                UnityEngine.Object.Destroy(source);
                UnityEngine.Object.Destroy(colors);
            }
        }

        private static double DecodeSrgb(byte channel)
        {
            var c = channel / 255.0;
            return c <= .04045 ? c / 12.92 : Math.Pow((c + .055) / 1.055, 2.4);
        }

        private static Result Compare(Color32[] values)
        {
            var result = new Result { rgba = new int[values.Length * 4] };
            for (var i = 0; i < values.Length; i++)
            {
                var c = values[i];
                Array.Copy(new int[] { c.r, c.g, c.b, c.a }, 0, result.rgba, i * 4, 4);
            }
            for (var i = 0; i < Packed.Length; i++)
            {
                var data = Packed[i];
                var color = Srgb[i];
                var heightClass = values[i];
                if (heightClass.r == data.r && heightClass.g == data.g && heightClass.b == data.b)
                    result.packedSamples++;
                var sourceX = data.r / 127.5 - 1;
                var sourceZ = data.g / 127.5 - 1;
                var sourceY = Math.Sqrt(Math.Max(0, 1 - sourceX * sourceX - sourceZ * sourceZ));
                var length = Math.Sqrt(2.25 * (sourceX * sourceX + sourceZ * sourceZ) + sourceY * sourceY);
                Channel(values[4 + i], new[] { .25 + data.r / 510.0, .25 + data.g / 510.0, data.b / 255.0, 1.0 }, result);
                Channel(values[8 + i], new[] { data.b / 510.0, 1 - .75 * data.g / 255.0, .75 + data.a / 1020.0, 1.0 }, result);
                Channel(values[12 + i], new[] { DecodeSrgb(color.r), DecodeSrgb(color.g), DecodeSrgb(color.b), 1.0 }, result);
                Channel(values[16 + i], new[] {
                    .5 + .75 * sourceX / length, .5 + .5 * sourceY / length,
                    .5 + .75 * sourceZ / length, data.a / 255.0,
                }, result);
            }
            result.passed = result.packedSamples == 4 && result.linearChannels == 64 && result.maxLinearError <= 1 / 255.0;
            if (!result.passed) result.failure = "portable_gpu_channels";
            return result;
        }

        private static void Channel(Color32 measured, double[] expected, Result result)
        {
            var channels = new[] { measured.r, measured.g, measured.b, measured.a };
            for (var i = 0; i < channels.Length; i++)
            {
                result.maxLinearError = Math.Max(result.maxLinearError, Math.Abs(channels[i] / 255.0 - expected[i]));
                result.linearChannels++;
            }
        }
    }
}
