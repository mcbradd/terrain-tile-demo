using System;
using System.Runtime.InteropServices;
using UnityEngine;

namespace TerrainCompanion
{
    public sealed class CompanionView : MonoBehaviour
    {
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
        public ShaderVariantCollection heroVariants;
        private int active = -1;
        private bool showClassMap;

#if UNITY_WEBGL && !UNITY_EDITOR
        [DllImport("__Internal")] private static extern void CompanionState(string id, string material);
#endif

        private void Start()
        {
            heroVariants.WarmUp();
            SelectAoi(places[0].id);
        }

        public void SelectAoi(string id)
        {
            var next = Array.FindIndex(places, place => place.id == id);
            if (next < 0) return;
            for (var i = 0; i < places.Length; i++) places[i].terrain.SetActive(i == next);
            active = next;
            Apply();
        }

        public void SelectMaterial(string name)
        {
            if (name != "terrain" && name != "class") return;
            showClassMap = name == "class";
            if (active >= 0) Apply();
        }

        private void Apply()
        {
            places[active].terrainMaterial.SetFloat("_ShowClass", showClassMap ? 1 : 0);
#if UNITY_WEBGL && !UNITY_EDITOR
            CompanionState(places[active].id, showClassMap ? "class" : "terrain");
#endif
        }

        private void OnGUI()
        {
            if (active < 0) return;
            GUILayout.BeginArea(new Rect(20, 20, 350, 155), GUI.skin.box);
            GUILayout.Label(places[active].label);
            GUILayout.Label($"EPSG:{places[active].epsg} · {places[active].datum} · source metres");
            GUILayout.BeginHorizontal();
            foreach (var place in places)
                if (GUILayout.Button(place.label)) SelectAoi(place.id);
            GUILayout.EndHorizontal();
            if (GUILayout.Button(showClassMap ? "Show relief" : "Show surface classes"))
                SelectMaterial(showClassMap ? "terrain" : "class");
            GUILayout.Label("Generator shown at inspection scale");
            GUILayout.EndArea();
        }
    }
}
