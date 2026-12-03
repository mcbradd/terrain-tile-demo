mergeInto(LibraryManager.library, {
  CompanionState: function(id, material, grid) {
    if (!Module.canvas.isConnected) return;
    document.documentElement.dataset.unityAoi = UTF8ToString(id);
    document.documentElement.dataset.unityMaterial = UTF8ToString(material);
    document.documentElement.dataset.unityGrid = UTF8ToString(grid);
    document.documentElement.dataset.unityState = 'interactive';
  },
  CompanionParity: function(result) {
    if (!Module.canvas.isConnected) return;
    document.documentElement.dataset.unityParity = UTF8ToString(result);
  },
  CompanionCamera: function(view, camera) {
    if (!Module.canvas.isConnected) return;
    document.documentElement.dataset.unityView = UTF8ToString(view);
    document.documentElement.dataset.unityCamera = UTF8ToString(camera);
  }
});
