import {createAssetsPage} from './assets/browser.js';
import {createDisplayLab, createXrEntryControls, createXrOverlay} from './display/lab.js';
import {createXrSessionController} from './display/xr-session.js';
import {element} from './components/controls.js';
import {createEvidencePage} from './evidence/page.js';
import {createRouteCodec} from './routes.js';
import {mountWorkbench} from './workbench.js';

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pathname = (path, base) => new URL(path, base);

async function json(base, path, {signal} = {}) {
  const res = await fetch(pathname(path,base), {signal,mode:'same-origin'});
  if (!res.ok) throw new Error('Data unavailable');
  return res.json();
}

export function mountProductionWorkbench({canvas, config, profileInfo, loadContext, resize, fit, view, pick,
  updateScene, setDisplay, retryChunk, updateReplay, attachXr, loadAnalysis, getStation}) {
  const {aoi,aois,contexts} = config ?? {};
  if (!aoi || !aois || !Object.hasOwn(aois,aoi)) throw new Error('Hosted places unavailable');
  const base = new URL('.', document.baseURI);
  const profiles = Object.keys(profileInfo);
  const profileCatalog = Object.fromEntries(Object.keys(aois).map(id => {
    const supported = Array.isArray(contexts?.[id]) ? contexts[id].filter(profile => profiles.includes(profile)) : profiles;
    return [id, {profiles:supported,defaultProfile:supported.includes('integrated_laptop') ? 'integrated_laptop' : supported[0]}];
  }));
  const routes = createRouteCodec({baseUrl:base,defaultAoi:aoi,places:profileCatalog});
  const root = document.getElementById('workbench');
  let ready;
  const first = new Promise(resolve => {ready = resolve;});
  let xr;
  document.body.classList.add('workbench-mode');

  const app = mountWorkbench(root, {
    canvas,routes,places:Object.entries(aois),address:location.href,history:window.history,
    name:'Terrain workbench',compactName:'Terrain',sourceLabel:'USGS terrain',
    bridge:{resize,fit,view,pick,updateScene,retryChunk,updateReplay,loadAnalysis,getStation,async loadContext(request,{signal,publish}) {
      try {
        if (xr?.getStatus().phase === 'active' || xr?.getStatus().phase === 'requesting') await xr.exit();
        if (signal.aborted) return;
        await loadContext(request,{signal,publish:snapshot => {
          publish(snapshot);
          ready();
        }});
      } catch (error) {
        if (!signal.aborted) ready();
        throw error;
      }
    }},
    presentation({dispatch,getState}) {
      const display = createDisplayLab({dispatch,onTreatment:setDisplay});
      const overlay = createXrOverlay();
      document.body.append(overlay.root);
      xr = createXrSessionController({getState,dispatch,overlayRoot:overlay.root,
        desktopInputs:()=>({keyboard:true,finePointer:matchMedia('(pointer:fine)').matches,
          coarsePointer:matchMedia('(pointer:coarse)').matches,touch:navigator.maxTouchPoints > 0}),
        restoreSelection:action => dispatch({...action,transient:true}),
        attach:args => attachXr({...args,getState,dispatch,exit:()=>xr.exit(),overlay:overlay.tools}),
      });
      const entry = createXrEntryControls(xr);
      entry.setReady(false);
      void xr.probe();
      return {
        element:element('div',{class:'wb-views'},display.element,entry.element),
        update(state) {
          display.update(state);
          entry.setReady(state.renderedContext?.coverage === 'settled');
        },
        focusEntry:entry.focusEntry,
        destroy() {entry.destroy(); void xr.destroy().finally(() => overlay.root.remove());},
      };
    },
    extraPages({selectItem}) {
      const assets = createAssetsPage({projectBase:base,selectItem,
        loadRevisions:config.asset_revisions === true ? ({signal} = {}) => json(base,'data/entities/revisions.json',{signal}) : undefined});
      const evidence = createEvidencePage({projectBase:base,
        reportPath:id => config.reports?.[id],
        unityPath:config.unity_path, videoPath:config.walkthrough_path, localBenchmarkPath:'?bench=1',
        loadEvidence:config.evidence === true ? async (context,{signal}) => {
          const projection = await json(base,'data/evidence.json',{signal});
          const result = projection.contexts?.[context.aoi]?.[context.profile];
          return hash(result?.contentId) ? result : null;
        } : undefined});
      return {assets:assets.element,evidence:evidence.element,update(state) {
        assets.update(state);
        evidence.update(state);
      }};
    },
  });
  return {...app,ready:first};
}
