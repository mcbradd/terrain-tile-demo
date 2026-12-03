using System;
using System.Collections;
using System.Runtime.InteropServices;
using UnityEngine;
using UnityEngine.Rendering;

namespace TerrainCompanion
{
    public sealed class CompanionView : MonoBehaviour
    {
        [Serializable]
        private sealed class CameraRecord
        {
            public Vector3 position;
            public Vector3 target;
            public float verticalFov, near, far;
        }

        [Serializable]
        public sealed class Place
        {
            public string id;
            public string label;
            public string datum;
            public string gridHash;
            public int epsg;
            public GameObject terrain;
            public Material terrainMaterial;
        }

        public Place[] places;
        public Camera viewCamera;
        public GameObject studio;
        public Bounds studioBounds;
        public ShaderVariantCollection heroVariants;
        public Material parityFixture;
        private int active = -1;
        private bool showClassMap;
        private string comparison = "workbench";
        private Vector3 heroPosition, heroScale;
        private Quaternion heroRotation;
        private Color terrainBackground;

#if UNITY_WEBGL && !UNITY_EDITOR
        private int frameRevision;
        private bool frameQueued;
        private Vector3 cameraTarget;
        [DllImport("__Internal")] private static extern void CompanionFrameQueued(int revision);
        [DllImport("__Internal")] private static extern void CompanionFrame(int revision, string id, string material, string grid, string view, string camera);

        private void QueueFrame()
        {
            CompanionFrameQueued(++frameRevision);
            if (frameQueued) return;
            frameQueued = true;
            StartCoroutine(PublishFrame());
        }

        private IEnumerator PublishFrame()
        {
            var frameEnd = new WaitForEndOfFrame();
            while (true)
            {
                // A GUI event can change the selection after the camera has already rendered this frame.
                yield return null;
                if (!SplashScreen.isFinished) continue;
                var revision = frameRevision;
                yield return frameEnd;
                if (revision != frameRevision) continue;
                frameQueued = false;
                CompanionFrame(revision, places[active].id, showClassMap ? "class" : "terrain", places[active].gridHash,
                    comparison, JsonUtility.ToJson(new CameraRecord {
                        position = TerrainSpace.IntoSource(viewCamera.transform.position), target = TerrainSpace.IntoSource(cameraTarget),
                        verticalFov = viewCamera.fieldOfView, near = viewCamera.nearClipPlane, far = viewCamera.farClipPlane,
                    }));
                yield break;
            }
        }
#endif

        private IEnumerator Start()
        {
            heroPosition = studio.transform.localPosition;
            heroScale = studio.transform.localScale;
            heroRotation = studio.transform.localRotation;
            terrainBackground = viewCamera.backgroundColor;
            heroVariants.WarmUp();
            SelectAoi(places[0].id);
            SelectComparison("workbench");
            yield return new WaitForEndOfFrame();
            ParitySwatches.Publish(parityFixture);
        }

        public void SelectAoi(string id)
        {
            var next = Array.FindIndex(places, place => place.id == id);
            if (next < 0) return;
            active = next;
            SetTerrainVisibility();
            Apply();
        }

        public void SelectMaterial(string name)
        {
            if (name != "terrain" && name != "class") return;
            showClassMap = name == "class";
            if (active >= 0) Apply();
        }

        public void SelectComparison(string name)
        {
            if (name != "terrain" && name != "workbench" && name != "studio") return;
            comparison = name;
            SetTerrainVisibility();
            studio.SetActive(name != "terrain");
            Vector3 target;
            if (name == "studio")
            {
                studio.transform.SetLocalPositionAndRotation(Vector3.zero, Quaternion.identity);
                studio.transform.localScale = Vector3.one;
                target = studioBounds.center;
                var radius = studioBounds.size.magnitude * .5f;
                var distance = radius / Mathf.Sin(18.5f * Mathf.Deg2Rad) * 1.12f;
                var horizontal = distance * Mathf.Cos(.32f);
                viewCamera.transform.position = target + new Vector3(
                    -horizontal * Mathf.Sin(.68f), distance * Mathf.Sin(.32f), horizontal * Mathf.Cos(.68f));
                viewCamera.fieldOfView = 37;
                viewCamera.nearClipPlane = radius / 30;
                viewCamera.farClipPlane = radius * 80;
                viewCamera.backgroundColor = ((Color)new Color32(230,233,227,255)).linear;
            }
            else
            {
                studio.transform.SetLocalPositionAndRotation(heroPosition, heroRotation);
                studio.transform.localScale = heroScale;
                target = new Vector3(-.12f, .09f, 0);
                viewCamera.transform.position = new Vector3(.24f, 1.24f, -1.85f);
                viewCamera.fieldOfView = 48;
                viewCamera.nearClipPlane = .02f;
                viewCamera.farClipPlane = 80;
                viewCamera.backgroundColor = terrainBackground;
            }
            viewCamera.transform.LookAt(target);
#if UNITY_WEBGL && !UNITY_EDITOR
            cameraTarget = target;
            QueueFrame();
#endif
        }

        private void SetTerrainVisibility()
        {
            for (var i = 0; i < places.Length; i++)
                places[i].terrain.SetActive(i == active && comparison != "studio");
        }

        private void Apply()
        {
            places[active].terrainMaterial.SetFloat("_ShowClass", showClassMap ? 1 : 0);
#if UNITY_WEBGL && !UNITY_EDITOR
            QueueFrame();
#endif
        }

        private void OnGUI()
        {
            if (active < 0) return;
            if (comparison == "terrain") return; // Keep matched terrain views clear of the controls.
            GUILayout.BeginArea(new Rect(20, 20, 350, 172), GUI.skin.box);
            GUILayout.Label(places[active].label);
            GUILayout.Label($"EPSG:{places[active].epsg} · {places[active].datum} · source metres");
            GUILayout.BeginHorizontal();
            foreach (var place in places)
                if (GUILayout.Button(place.label)) SelectAoi(place.id);
            GUILayout.EndHorizontal();
            if (GUILayout.Button(showClassMap ? "Show relief" : "Show surface classes"))
                SelectMaterial(showClassMap ? "terrain" : "class");
            if (GUILayout.Button(comparison == "studio" ? "Back to terrain workbench" : "Generator studio"))
                SelectComparison(comparison == "studio" ? "workbench" : "studio");
            GUILayout.Label(comparison == "studio" ? "Source-scale generator · metres" : "Generator shown at inspection scale");
            GUILayout.EndArea();
        }
    }
}
