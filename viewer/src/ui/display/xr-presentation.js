import * as THREE from 'three';
import {mountXrToolMirror} from './lab.js';
import {createXrAnnotations, slateObstacle} from './xr-annotations.js';
import {bindXrSelect} from './xr-input.js';
import {createXrSlate} from './xr-slate.js';
import {createXrTools} from './xr-tools.js';

// The same root-anchored objects render into every view of the renderer's XR camera.
// The caller owns framebuffer, active session, geometry scale, and room interaction.
export function createXrPresentation({
  session, signal, referenceSpace, referenceSpaceType, treatment, scene, getState, dispatch, exit,
  placeTable, getMarkers, occluded, getSelectedLabel, overlay,
}) {
  const group = new THREE.Group();
  group.name = 'Immersive table controls';
  scene.add(group);
  let overlayMirror;
  let slate;
  let disposed = false;
  const tools = createXrTools({getState, dispatch, getSelectedLabel, exit,
    recenter:() => slate.recenter(), setDepth:depth => slate.setDepth(depth)});
  const annotations = createXrAnnotations({treatment});
  slate = createXrSlate({tools, treatment, onAnchor({position, orientation}) {
    placeTable?.({viewerPosition:position, orientation, basis:referenceSpaceType, placement:'fixed-reference'});
  }});
  group.add(slate.group, annotations.group);

  const unbind = bindXrSelect({session, referenceSpace, signal, select(input) {
    if (slate.select(input)) overlayMirror?.update();
  }});
  if (overlay && session.domOverlayState) overlayMirror = mountXrToolMirror(overlay, {tools, treatment,
    onHighlight:id => slate.highlight(id), onActivate(id) {
      if (tools.activate(id)) {
        slate.update();
        overlayMirror.update();
      }
    }});

  return {
    group, slate, tools,
    frame(frame, camera) {
      if (disposed || !frame) return;
      slate.frame(frame, referenceSpace);
      const cameras = camera?.isArrayCamera ? camera.cameras : camera ? [camera] : [];
      if (getMarkers && cameras.length && slate.group.visible) {
        annotations.update(getMarkers(getState()), {cameras, orientation:slate.group.quaternion,
          panelObstacle:slateObstacle(slate.panel, cameras), occluded});
      }
      overlayMirror?.update();
    },
    recenter:slate.recenter,
    referenceReset:slate.referenceReset,
    dispose() {
      if (disposed) return;
      disposed = true;
      unbind();
      overlayMirror?.destroy();
      annotations.dispose();
      slate.dispose();
      group.removeFromParent();
    },
  };
}
