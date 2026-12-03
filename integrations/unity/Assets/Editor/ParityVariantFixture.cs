using System;
using System.Collections.Generic;
using UnityEditor.Build;
using UnityEditor.Rendering;
using UnityEngine;
using UnityEngine.Rendering;

namespace TerrainCompanion.Editor
{
    internal sealed class ParityVariantFixture : IPreprocessShaders
    {
        internal static bool Enabled => Array.Exists(Environment.GetCommandLineArgs(), arg => arg == "-terrainStripParity");
        public int callbackOrder => 1000;

        public void OnProcessShader(Shader shader, ShaderSnippetData snippet, IList<ShaderCompilerData> variants)
        {
            if (!Enabled || shader.name != "Hidden/Terrain Companion/Parity Swatches") return;
            var keyword = new ShaderKeyword(shader, "PARITY_SWATCH");
            var removed = 0;
            for (var index = variants.Count - 1; index >= 0; index--)
            {
                if (!variants[index].shaderKeywordSet.IsEnabled(keyword)) continue;
                variants.RemoveAt(index);
                removed++;
            }
            Debug.Log($"TERRAIN_PARITY_NEGATIVE stripped {removed} swatch variants");
        }
    }
}
