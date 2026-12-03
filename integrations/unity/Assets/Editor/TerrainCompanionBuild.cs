using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Experimental.Rendering;
using UnityEngine.Rendering;
using UnityEngine.Rendering.Universal;

namespace TerrainCompanion.Editor
{
    public static class TerrainCompanionBuild
    {
        private const string Generated = "Assets/Generated";
        private const string Imported = "Assets/LocalInputs";
        private const string Scene = Generated + "/Companion.unity";
        private const string Version = "6000.3.9f1";
        private static int checks;

        [Serializable] public class Entry { public string path, sha256; public int bytes; }
        [Serializable] public class Landmark { public float[] source_m; }
        [Serializable] public class MeshEntry : Entry
        {
            public float[] min, max;
            public string[] textures;
            public int triangles;
            public Landmark[] landmarks;
        }
        [Serializable] public class TextureEntry : Entry { public string id, format, filter, wrap; public int width, height, mip_levels; }
        [Serializable] public class SurfaceClass { public int index; public string color_srgb; }
        [Serializable] private class RampStop { public float t; public string srgb; }
        [Serializable] private class Look
        {
            public int schema;
            public string mode, clear_srgb, line_srgb, plinth_srgb;
            public RampStop[] ramp;
            public float shade_base, shade_gain, shade_max, ao_floor, alpha_index, alpha_minor;
        }
        [Serializable] public class Aoi
        {
            public string id, name, datum, grid_sha256;
            public int epsg;
            public float extent_m, table_scale, exaggeration, height_min_m, height_max_m;
            public float east_origin_m, north_origin_m;
            public MeshEntry[] batches;
            public TextureEntry[] textures;
            public SurfaceClass[] surface_classes;
        }
        [Serializable] public class Input
        {
            public int schema;
            public string source_sha, profile;
            public Aoi[] aois;
            public MeshEntry hero, scan;
            public Entry[] files;
        }
        [Serializable] private class Receipt
        {
            public string editor, source_sha, input_manifest_sha256, package_lock_sha256;
            public int checks;
            public bool web_built;
            public bool parity_variant_stripped;
            public string[] aois;
            public long web_download_bytes;
            public Entry[] web_files;
        }

        private static string Argument(string name)
        {
            var args = Environment.GetCommandLineArgs();
            var at = Array.IndexOf(args, name);
            if (at < 0 || at + 1 >= args.Length) throw new ArgumentException("Missing argument " + name);
            return args[at + 1];
        }

        private static void Check(bool condition, string label)
        {
            if (!condition) throw new InvalidDataException("Terrain companion check failed: " + label);
            checks++;
        }

        private static bool Digest(string value) => value != null && Regex.IsMatch(value, "^[a-f0-9]{64}$");

        private static string Hash(string path)
        {
            using var stream = File.OpenRead(path);
            using var digest = SHA256.Create();
            return BitConverter.ToString(digest.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        }

        private static string AssetPath(string relative) => Imported + "/" + relative;

        private static string SafeFile(string root, string relative)
        {
            if (relative == null || !Regex.IsMatch(relative, @"^[a-zA-Z0-9_.-]+(/[a-zA-Z0-9_.-]+)*$") ||
                relative.Split('/').Any(part => part == "." || part == ".."))
                throw new InvalidDataException("Unsafe portable filename");
            return Path.Combine(root, relative);
        }

        private static Input Stage(string root, string expected)
        {
            var path = Path.Combine(root, "input-manifest.json");
            Check(Digest(expected) && Hash(path) == expected, "independent input manifest digest");
            var input = JsonUtility.FromJson<Input>(File.ReadAllText(path));
            Check(input != null && input.schema == 1 && Regex.IsMatch(input.source_sha, "^[a-f0-9]{40}$"),
                "input version and source commit");
            var expectedNames = new HashSet<string> { "input-manifest.json" };
            foreach (var entry in input.files)
            {
                var source = SafeFile(root, entry.path);
                Check(expectedNames.Add(entry.path) && Digest(entry.sha256) &&
                    new FileInfo(source).Length == entry.bytes && Hash(source) == entry.sha256,
                    "exact portable bytes for " + entry.path);
            }
            var observed = Directory.GetFiles(root, "*", SearchOption.AllDirectories)
                .Select(file => Path.GetRelativePath(root, file).Replace('\\', '/'));
            Check(expectedNames.SetEquals(observed), "staged input allowlist");
            foreach (var entry in input.files)
            {
                var target = AssetPath(entry.path);
                Directory.CreateDirectory(Path.GetDirectoryName(target));
                File.Copy(SafeFile(root, entry.path), target, true);
            }
            return input;
        }

        private static void ConfigureRenderPipeline()
        {
            Check(Application.unityVersion == Version, "expected Unity editor " + Version);
            Directory.CreateDirectory(Generated);
            AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
            const string pipePath = Generated + "/UniversalPipeline.asset";
            var pipeline = AssetDatabase.LoadAssetAtPath<UniversalRenderPipelineAsset>(pipePath);
            if (pipeline == null)
            {
                var renderer = ScriptableObject.CreateInstance<UniversalRendererData>();
                AssetDatabase.CreateAsset(renderer, Generated + "/UniversalRenderer.asset");
                pipeline = UniversalRenderPipelineAsset.Create(renderer);
                AssetDatabase.CreateAsset(pipeline, pipePath);
            }
            // Match the single unshadowed key light in the companion scene. A stale
            // multi-light/shadow keyword combination is a strict Web rendering error.
            var pipelineSettings = new SerializedObject(pipeline);
            pipelineSettings.FindProperty("m_MainLightShadowsSupported").boolValue = false;
            pipelineSettings.FindProperty("m_AnyShadowsSupported").boolValue = false;
            pipelineSettings.FindProperty("m_AdditionalLightsRenderingMode").intValue = (int)LightRenderingMode.Disabled;
            pipelineSettings.ApplyModifiedPropertiesWithoutUndo();
            GraphicsSettings.defaultRenderPipeline = pipeline;
            QualitySettings.renderPipeline = pipeline;
            PlayerSettings.colorSpace = ColorSpace.Linear;
            PlayerSettings.strictShaderVariantMatching = true;
            PlayerSettings.productName = "Terrain Companion";
            PlayerSettings.companyName = "Terrain Tile Demo";
            PlayerSettings.WebGL.decompressionFallback = false;
            PlayerSettings.WebGL.compressionFormat = WebGLCompressionFormat.Disabled;
            PlayerSettings.WebGL.threadsSupport = false;
            PlayerSettings.WebGL.dataCaching = false;
            PlayerSettings.WebGL.template = "PROJECT:TerrainCompanion";
            PlayerSettings.defaultWebScreenWidth = 1600;
            PlayerSettings.defaultWebScreenHeight = 885;
            AssetDatabase.SaveAssets();
        }

        private static GameObject Import(string relative)
        {
            var path = AssetPath(relative);
            AssetDatabase.ImportAsset(path, ImportAssetOptions.ForceSynchronousImport | ImportAssetOptions.ForceUpdate);
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(path);
            Check(prefab != null, "glTFast imported " + relative);
            return (GameObject)PrefabUtility.InstantiatePrefab(prefab);
        }

        private static Bounds BoundsOf(GameObject result)
        {
            var filters = result.GetComponentsInChildren<MeshFilter>();
            Check(filters.Length == 1, "single imported mesh " + result.name);
            var filter = filters[0];
            var mesh = filter.sharedMesh.bounds;
            var bounds = new Bounds(filter.transform.TransformPoint(mesh.min), Vector3.zero);
            for (var x = 0; x <= 1; x++)
                for (var y = 0; y <= 1; y++)
                    for (var z = 0; z <= 1; z++)
                        bounds.Encapsulate(filter.transform.TransformPoint(new Vector3(
                            x == 0 ? mesh.min.x : mesh.max.x,
                            y == 0 ? mesh.min.y : mesh.max.y,
                            z == 0 ? mesh.min.z : mesh.max.z)));
            return bounds;
        }

        private static Bounds CheckMesh(GameObject result, MeshEntry expected, float tolerance)
        {
            var actual = BoundsOf(result);
            var minimum = new Vector3(-expected.max[0], expected.min[1], expected.min[2]);
            var maximum = new Vector3(-expected.min[0], expected.max[1], expected.max[2]);
            Check(Vector3.Distance(actual.min, minimum) <= tolerance &&
                Vector3.Distance(actual.max, maximum) <= tolerance, "independent handedness, bounds and metres " + expected.path);
            var filter = result.GetComponentInChildren<MeshFilter>();
            var mesh = filter.sharedMesh;
            Check(mesh.GetIndexCount(0) == expected.triangles * 3L, "source primitive triangle count " + expected.path);
            var vertices = mesh.vertices.Select(filter.transform.TransformPoint).ToArray();
            Check(expected.landmarks.Length >= 3 && expected.landmarks.All(landmark =>
            {
                var point = landmark.source_m;
                var destination = new Vector3(-point[0], point[1], point[2]);
                return vertices.Any(vertex => (vertex - destination).sqrMagnitude <= tolerance * tolerance);
            }), "independent source landmarks " + expected.path);
            return actual;
        }

        private static void CheckFixture()
        {
            // Independent expected vertices and normal of fixture/asymmetric.glb.
            var result = Import("fixture/asymmetric.glb");
            var filter = result.GetComponentInChildren<MeshFilter>();
            var mesh = filter.sharedMesh;
            var actual = mesh.vertices.Select(filter.transform.TransformPoint).ToArray();
            var expected = new Vector3[] { new(-1,2,3), new(-4,2,4), new(-1,4,5) };
            Check(actual.Length == expected.Length && expected.All(v => actual.Any(p => Vector3.Distance(v,p) <= .001f)),
                "asymmetric landmark coordinates prove single reflection");
            var ix = mesh.triangles;
            var cross = Vector3.Cross(actual[ix[1]] - actual[ix[0]], actual[ix[2]] - actual[ix[0]]).normalized;
            var normal = new Vector3(1,-3,3).normalized;
            Check(Vector3.Angle(cross, normal) <= .1f, "analytic mesh face winding");
            Check(mesh.normals.Length == 3 &&
                mesh.normals.All(n => Vector3.Angle(filter.transform.TransformDirection(n).normalized, normal) <= .1f),
                "analytic vertex normal after glTFast conversion");
            var tangent = new Vector3(-3, 0, 1).normalized;
            var mapped = 2f * tangent + normal;
            Check(mesh.tangents.Length == 3 && mesh.tangents.All(value =>
            {
                var corrected = TerrainSpace.ImportedTangent(value);
                return corrected.w == -1 && Vector3.Angle(corrected, tangent) <= .1f &&
                    Vector3.Angle(2f * (Vector3)corrected + normal, mapped) <= .1f;
            }), "directional tangent-space fixture");
            Check(mesh.uv.Length == 3 && mesh.uv.Any(uv => Vector2.Distance(uv, new Vector2(.1f, .8f)) < .00001f),
                  "asymmetric image row after import");
            UnityEngine.Object.DestroyImmediate(result);
        }

        private static Texture2D Texture(TextureEntry desc, string aoi)
        {
            var format = desc.format switch { "RG8_UNORM" => TextureFormat.RG16,
                "RGBA8_UNORM" => TextureFormat.RGBA32, "R8_UINT" => TextureFormat.R8,
                _ => throw new InvalidDataException("Unsupported canonical texture format " + desc.format) };
            var texture = new Texture2D(desc.width, desc.height, format, desc.mip_levels, true)
            {
                name = desc.id, wrapMode = TextureWrapMode.Clamp, filterMode = desc.filter switch
                {
                    "nearest" => FilterMode.Point, "bilinear" => FilterMode.Bilinear, "trilinear" => FilterMode.Trilinear,
                    _ => throw new InvalidDataException("Unsupported canonical texture filter")
                }
            };
            Check(desc.wrap == "clamp" && texture.mipmapCount == desc.mip_levels &&
                  !GraphicsFormatUtility.IsSRGBFormat(texture.graphicsFormat), "linear texture/filter/mips " + desc.path);
            var bytes = File.ReadAllBytes(AssetPath(desc.path));
            texture.LoadRawTextureData(bytes);
            texture.Apply(false, false);
            Check(texture.GetRawTextureData<byte>().ToArray().SequenceEqual(bytes), "exact uploaded texel and row order " + desc.path);
            if (desc.id == "height")
                Check(TerrainSpace.PackedHeight(bytes[0], bytes[1]) == bytes[0] * 256 + bytes[1], "height code " + aoi);
            else if (desc.id == "class")
                Check(TerrainSpace.ClassAt(bytes, desc.width, desc.height, 1, 1) == bytes[desc.width + 1], "class id " + aoi);
            SaveObject(texture, Generated + "/" + aoi + "_" + desc.id + ".asset");
            return texture;
        }

        private static void SaveObject(UnityEngine.Object value, string path)
        {
            if (AssetDatabase.LoadMainAssetAtPath(path) != null) AssetDatabase.DeleteAsset(path);
            AssetDatabase.CreateAsset(value, path);
        }

        private static Color Linear(string srgb)
        {
            Check(ColorUtility.TryParseHtmlString(srgb, out var color), "reference sRGB colour " + srgb);
            return color.linear;
        }

        private static CompanionView.Place MakeTerrain(Aoi aoi, Look look)
        {
            Check(aoi.datum == "NAVD88" && Digest(aoi.grid_sha256) &&
                aoi.table_scale == 8000 && aoi.extent_m == 10240 && aoi.batches.Length >= 1,
                "canonical placement inputs " + aoi.id);
            var root = new GameObject(aoi.id);
            var materialShader = Shader.Find("Terrain Companion/Relief");
            Check(materialShader != null, "terrain shader compiled");
            var material = new Material(materialShader);
            foreach (var desc in aoi.textures)
            {
                var name = desc.id switch { "height" => "_Height", "nao" => "_NormalsAO", "class" => "_Classes",
                    _ => throw new InvalidDataException("Unexpected sidecar " + desc.id) };
                material.SetTexture(name, Texture(desc, aoi.id));
            }
            material.SetFloat("_ExtentM", aoi.extent_m);
            material.SetFloat("_HeightMin", aoi.height_min_m);
            material.SetFloat("_HeightMax", aoi.height_max_m);
            material.SetFloat("_Exaggeration", aoi.exaggeration);
            material.SetVector("_RampT", new Vector4(look.ramp[0].t, look.ramp[1].t, look.ramp[2].t, look.ramp[3].t));
            for (var i = 0; i < look.ramp.Length; i++)
                material.SetVector("_Ramp" + i, Linear(look.ramp[i].srgb));
            Check(aoi.surface_classes.Length is >= 1 and <= 8 &&
                aoi.surface_classes.Select(entry => entry.index).SequenceEqual(Enumerable.Range(0, aoi.surface_classes.Length)),
                "source surface palette order " + aoi.id);
            var palette = aoi.surface_classes.Select(entry => (Vector4)Linear(entry.color_srgb)).ToList();
            while (palette.Count < 8) palette.Add(palette[^1]);
            for (var i = 0; i < palette.Count; i++) material.SetVector("_Class" + i, palette[i]);
            material.SetVector("_LineColor", Linear(look.line_srgb));
            material.SetVector("_PlinthColor", Linear(look.plinth_srgb));
            material.SetVector("_Shading", new Vector4(look.shade_base, look.shade_gain, look.shade_max, look.ao_floor));
            material.SetVector("_LineAlpha", new Vector4(look.alpha_minor, look.alpha_index, 0, 0));
            SaveObject(material, Generated + "/" + aoi.id + "_relief.mat");

            foreach (var batch in aoi.batches)
            {
                var instance = Import(batch.path);
                CheckMesh(instance, batch, .1f);
                foreach (var renderer in instance.GetComponentsInChildren<MeshRenderer>()) renderer.sharedMaterial = material;
                instance.transform.SetParent(root.transform, false);
            }
            root.transform.localScale = new Vector3(1, aoi.exaggeration, 1) / aoi.table_scale;
            root.transform.position = TerrainSpace.TablePoint(Vector3.zero, aoi.extent_m, aoi.height_min_m,
                                                              aoi.table_scale, aoi.exaggeration);
            return new CompanionView.Place { id = aoi.id, label = aoi.name, datum = aoi.datum, epsg = aoi.epsg,
                gridHash = aoi.grid_sha256, terrain = root, terrainMaterial = material };
        }

        private static (GameObject, Bounds) ImportMaterialAsset(MeshEntry asset)
        {
            var result = Import(asset.path);
            var bound = CheckMesh(result, asset, .001f);
            foreach (var renderer in result.GetComponentsInChildren<MeshRenderer>())
            {
                var mat = renderer.sharedMaterial;
                Check(mat != null && mat.shader != null && !mat.shader.name.Contains("Error"), "valid glTF PBR material " + asset.path);
                foreach (var name in asset.textures)
                {
                    Check(mat.HasProperty(name) && mat.GetTexture(name) != null,
                          $"assigned PBR channel {name} in {asset.path} ({mat.shader.name})");
                    var texture = mat.GetTexture(name);
                    Check(GraphicsFormatUtility.IsSRGBFormat(texture.graphicsFormat) == (name == "baseColorTexture"),
                          "PBR texture colour space " + name);
                }
            }
            return (result, bound);
        }

        private static Material PrepareWebHero(GameObject hero, MeshEntry asset)
        {
            // glTFast validates the source material and loads every declared channel.
            // The companion binds those exact maps to its constrained URP forward pass.
            var renderer = hero.GetComponentInChildren<MeshRenderer>();
            var imported = renderer.sharedMaterial;
            var shader = Shader.Find("Terrain Companion/Portable PBR");
            Check(shader != null, "portable URP shader compiled");
            var material = new Material(shader);
            foreach (var name in asset.textures) material.SetTexture(name, imported.GetTexture(name));
            material.SetColor("baseColorFactor", imported.GetColor("baseColorFactor"));
            foreach (var factor in new[] { "metallicFactor", "roughnessFactor", "normalTexture_scale" })
                material.SetFloat(factor, imported.GetFloat(factor));
            if (asset.textures.Contains("occlusionTexture"))
                material.SetFloat("occlusionTexture_strength", imported.GetFloat("occlusionTexture_strength"));
            SaveObject(material, Generated + "/HeroPbr.mat");
            renderer.sharedMaterial = material;

            var filter = hero.GetComponentInChildren<MeshFilter>();
            var mesh = UnityEngine.Object.Instantiate(filter.sharedMesh);
            Check(mesh.tangents.Length == mesh.vertexCount, "portable entity has source tangents");
            mesh.tangents = mesh.tangents.Select(TerrainSpace.ImportedTangent).ToArray();
            SaveObject(mesh, Generated + "/HeroMesh.asset");
            filter.sharedMesh = mesh;
            return material;
        }

        private static void SaveScene(Input input)
        {
            EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
            AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
            CheckFixture();
            Check(input.aois.Select(aoi => aoi.id).SequenceEqual(new[] { "anza_borrego_01", "st_helens_01" }),
                  "both required AOI identities");
            var look = JsonUtility.FromJson<Look>(File.ReadAllText(AssetPath("look/opaque.json")));
            Check(look.schema == 1 && look.mode == "opaque" && look.ramp.Length == 4, "opaque viewer reference look");
            var behaviour = new GameObject("TerrainCompanion").AddComponent<CompanionView>();
            behaviour.places = input.aois.Select(aoi => MakeTerrain(aoi, look)).ToArray();
            var fixtureShader = Shader.Find("Hidden/Terrain Companion/Parity Swatches");
            Check(fixtureShader != null, "strict parity swatch shader compiled");
            var fixtureMaterial = new Material(fixtureShader);
            fixtureMaterial.EnableKeyword("PARITY_SWATCH");
            SaveObject(fixtureMaterial, Generated + "/ParitySwatches.mat");
            behaviour.parityFixture = fixtureMaterial;
            var (hero, bounds) = ImportMaterialAsset(input.hero);
            var (scan, _) = ImportMaterialAsset(input.scan);
            UnityEngine.Object.DestroyImmediate(scan); // Verified inspection asset, kept off the terrain.
            var material = PrepareWebHero(hero, input.hero);
            var heroVariants = new ShaderVariantCollection();
            var variant = new ShaderVariantCollection.ShaderVariant(material.shader, PassType.ScriptableRenderPipeline);
            Check(heroVariants.Add(variant), "pinned URP hero shader variant");
            Check(heroVariants.Add(new ShaderVariantCollection.ShaderVariant(
                fixtureShader, PassType.Normal, "PARITY_SWATCH")), "pinned parity fixture shader variant");
            SaveObject(heroVariants, Generated + "/HeroVariants.shadervariants");
            behaviour.heroVariants = heroVariants;
            var scale = .38f / Mathf.Max(bounds.size.x, Mathf.Max(bounds.size.y, bounds.size.z));
            hero.transform.localScale = Vector3.one * scale;
            hero.transform.position = new Vector3(-.81f, .02f, -.28f) - new Vector3(bounds.center.x, bounds.min.y, bounds.center.z) * scale;
            hero.transform.rotation = TerrainSpace.Heading(255);
            behaviour.studio = hero;
            behaviour.studioBounds = bounds;
            var camera = new GameObject("Camera").AddComponent<Camera>();
            camera.transform.position = new Vector3(.24f, 1.24f, -1.85f);
            camera.transform.LookAt(new Vector3(-.12f, .09f, 0));
            camera.fieldOfView = 48;
            camera.clearFlags = CameraClearFlags.SolidColor;
            camera.backgroundColor = Linear(look.clear_srgb);
            behaviour.viewCamera = camera;
            var light = new GameObject("Sun").AddComponent<Light>();
            light.type = LightType.Directional;
            light.shadows = LightShadows.None;
            light.intensity = 1.8f;
            Check(ColorUtility.TryParseHtmlString("#FFEAD1", out var keyColor), "generator studio key light colour");
            light.color = keyColor;
            light.transform.rotation = Quaternion.LookRotation(new Vector3(-1.5f, -2, .8f));
            RenderSettings.ambientLight = new Color(.6f,.6f,.6f);
            Check(EditorSceneManager.SaveScene(EditorSceneManager.GetActiveScene(), Scene), "portable Web scene saved");
            AssetDatabase.SaveAssets();
        }

        private static void StampDownloadSize(string directory)
        {
            var index = Path.Combine(directory, "index.html");
            var html = File.ReadAllText(index);
            var runtime = Directory.GetFiles(Path.Combine(directory, "Build"), "*", SearchOption.AllDirectories)
                .Sum(file => new FileInfo(file).Length);
            var total = runtime + Encoding.UTF8.GetByteCount(html);
            Check(runtime > 0 && total <= 64 * 1024 * 1024, "full two-AOI Web payload <=64 MiB");
            foreach (var item in new[] { (attribute: "player", bytes: total), (attribute: "runtime", bytes: runtime) })
            {
                var placeholder = $"data-{item.attribute}-bytes=\"00000000\"";
                Check(Regex.Matches(html, placeholder).Count == 1, $"unique {item.attribute} byte placeholder");
                html = html.Replace(placeholder, $"data-{item.attribute}-bytes=\"{item.bytes:D8}\"");
            }
            File.WriteAllText(index, html, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            Check(runtime + new FileInfo(index).Length == total, "exact displayed Web download size");
        }

        private static Entry[] WebFiles(string directory)
        {
            var files = Directory.GetFiles(directory, "*", SearchOption.AllDirectories).OrderBy(path => path, StringComparer.Ordinal)
                .Select(file => new Entry { path = Path.GetRelativePath(directory, file).Replace('\\','/'),
                    sha256 = Hash(file), bytes = checked((int)new FileInfo(file).Length) }).ToArray();
            Check(files.Any(f => f.path.EndsWith(".loader.js")) && files.Any(f => f.path.EndsWith(".framework.js")) &&
                  files.Any(f => f.path.EndsWith(".wasm")) && files.Any(f => f.path.EndsWith(".data")),
                  "complete uncompressed Web output");
            Check(files.Sum(file => (long)file.bytes) <= 64 * 1024 * 1024, "full two-AOI Web payload <=64 MiB");
            return files;
        }

        public static void VerifyPortable() => Run(false);
        public static void BuildWeb() => Run(true);

        private static void Run(bool build)
        {
            try
            {
                var digest = Argument("-terrainInputSha");
                ConfigureRenderPipeline();
                var input = Stage(Argument("-terrainInput"), digest);
                SaveScene(input);
                var output = build ? Argument("-terrainOutput") : null;
                Entry[] files = Array.Empty<Entry>();
                if (build)
                {
                    var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
                    {
                        scenes = new[] { Scene }, locationPathName = output, target = BuildTarget.WebGL,
                        options = BuildOptions.StrictMode
                    });
                    Check(report.summary.result == BuildResult.Succeeded, "actual Unity Web build " + report.summary.result);
                    StampDownloadSize(output);
                    files = WebFiles(output);
                }
                var receipt = new Receipt
                {
                    editor = Application.unityVersion, source_sha = input.source_sha,
                    input_manifest_sha256 = digest, package_lock_sha256 = Hash("Packages/packages-lock.json"),
                    checks = checks, web_built = build,
                    parity_variant_stripped = ParityVariantFixture.Enabled,
                    aois = input.aois.Select(aoi => aoi.id).ToArray(),
                    web_download_bytes = files.Sum(file => (long)file.bytes), web_files = files
                };
                File.WriteAllText(Argument("-terrainEvidence"), JsonUtility.ToJson(receipt, true) + "\n");
                Debug.Log($"TERRAIN_COMPANION_PASS checks={checks} webBytes={receipt.web_download_bytes}");
                EditorApplication.Exit(0);
            }
            catch (Exception error)
            {
                Debug.LogException(error);
                EditorApplication.Exit(1);
            }
        }
    }
}
