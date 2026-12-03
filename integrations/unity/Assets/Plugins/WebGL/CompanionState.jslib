mergeInto(LibraryManager.library, {
  CompanionFrameQueued: function(revision) {
    Module.canvas.terrainFrameRevision = revision;
  },
  CompanionFrame: function(revision, id, material, grid, view, camera) {
    var canvas = Module.canvas;
    var frame = {revision: revision, aoi: UTF8ToString(id), material: UTF8ToString(material), grid: UTF8ToString(grid),
      view: UTF8ToString(view), camera: UTF8ToString(camera)};
    requestAnimationFrame(function() {
      requestAnimationFrame(function() {
        if (!canvas.isConnected || canvas.terrainFrameRevision !== revision) return;
        canvas.dispatchEvent(new CustomEvent('terrain-companion-frame', {detail: frame}));
      });
    });
  },
  CompanionParity: function(result) {
    if (!Module.canvas.isConnected) return;
    document.documentElement.dataset.unityParity = UTF8ToString(result);
  }
});
