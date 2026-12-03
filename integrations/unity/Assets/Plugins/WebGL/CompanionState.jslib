mergeInto(LibraryManager.library, {
  CompanionState: function(id, material) {
    document.documentElement.dataset.unityAoi = UTF8ToString(id);
    document.documentElement.dataset.unityMaterial = UTF8ToString(material);
    document.documentElement.dataset.unityState = 'interactive';
  }
});
