import * as THREE from 'three';

export function createSceneItemSpherePicker() {
  // This shared proxy never enters the rendered scene or allocates GPU resources.
  const proxy = new THREE.Mesh(new THREE.SphereGeometry(1,12,8),new THREE.MeshBasicMaterial());
  const ray = new THREE.Raycaster();
  const matrix = new THREE.Matrix4();
  const center = new THREE.Vector3();
  const eyeCenter = new THREE.Vector3();
  const scale = new THREE.Vector3();
  return function pickSceneSphere({x,y,rect,rendered,viewer,instances,terrainGroup}) {
    if (rendered?.activeSurfaceId !== viewer.activeSurfaceId || !viewer.toggles.entities ||
        rect.width < 1 || rect.height < 1) return null;
    viewer.camera.updateMatrixWorld();
    ray.setFromCamera(new THREE.Vector2(2*x/rect.width-1,1-2*y/rect.height),viewer.camera);
    const terrainDistance = ray.intersectObjects(terrainGroup.children,false)[0]?.distance ?? Infinity;
    function sphereRadius(item) {
      const {mesh,index,meta} = item;
      mesh.updateWorldMatrix(true,false);
      mesh.getMatrixAt(index,matrix);
      matrix.premultiply(mesh.matrixWorld);
      const {min,max} = meta.bbox_m;
      center.set((min[0]+max[0])/2,(min[1]+max[1])/2,(min[2]+max[2])/2).applyMatrix4(matrix);
      const depth = -eyeCenter.copy(center).applyMatrix4(viewer.camera.matrixWorldInverse).z;
      const boundsRadius = Math.hypot(max[0]-min[0],max[1]-min[1],max[2]-min[2])/2*matrix.getMaxScaleOnAxis();
      // A 24 CSS-pixel minimum diameter keeps distant items easy to acquire.
      const pixelRadius = 24*Math.max(0,depth)/(rect.height*viewer.camera.projectionMatrix.elements[5]);
      return Math.max(boundsRadius*1.15,pixelRadius)*1.08;
    }
    let generatorRadius = 0;
    for (const item of instances) {
      if ((item.entry?.entity ?? item.mesh.name) === 'ent_generator_portable_a' &&
          item.mesh.visible && item.index < item.mesh.count) {
        generatorRadius = Math.max(generatorRadius,sphereRadius(item));
      }
    }
    let nearest = terrainDistance, selected = null;
    for (const item of instances) {
      if (!item.mesh.visible || item.index >= item.mesh.count) continue;
      const radius = Math.max(sphereRadius(item),generatorRadius);
      if (eyeCenter.z >= 0) continue;
      proxy.matrixWorld.compose(center,proxy.quaternion,scale.setScalar(radius));
      const hit = ray.intersectObject(proxy,false)[0];
      if (hit && hit.distance < nearest) {
        nearest = hit.distance;
        selected = item;
      }
    }
    return selected ? {id:selected.selectionId,origin:'public'} : null;
  };
}
