import {createAssetsPage} from './assets/browser.js';
import {createDisplayLab, createXrEntryControls, createXrOverlay} from './display/lab.js';
import {assetUrl} from './assets/files.js';
import {createXrSessionController} from './display/xr-session.js';
import {element} from './components/controls.js';
import {createEvidencePage} from './evidence/page.js';
import {createReleaseTransport} from './evidence/release-transport.js';
import {createRouteCodec} from './routes.js';
import {mountWorkbench} from './workbench.js';

const GENERATOR = 'ent_generator_portable_a';
const pathname = (path, base) => new URL(path, base);

async function json(base, path, {signal} = {}) {
  const res = await fetch(pathname(path,base), {signal,mode:'same-origin'});
  if (!res.ok) throw new Error('Data unavailable');
  return res.json();
}

function guideActions(action,config,base,state) {
  if (action === 'budgets') return [{label:'Compare terrain budgets'}];
  if (action === 'shelf') return [{label:'Inspect the recorded Perforce shelf',value:'perforce-workflow'}];
  if (action === 'provenance') return [{label:'Show source and provenance'}];
  if (action === 'generator') return [{label:'Open portable generator',value:GENERATOR}];
  if (action === 'validation') return [{label:'Open portable validation',value:GENERATOR},
    ...(config.portfolio ? [] : [{label:'Show Blender validation evidence',value:'native-blender'}])];
  if (action === 'evidence') return [{label:'Open Evidence'}];
  if (action === 'replay') return [{label:'Open replay'}];
  if (action === 'revision') return [{label:'Asset revision history',value:'asset-revision-history'},
    {label:'Perforce workflow',value:'perforce-workflow'}];
  const path = action === 'unity' ? config.unity_path : config.walkthrough_path;
  const label = action === 'unity' ? 'Open Unity companion' : 'Watch walkthrough and read transcript';
  if (path) {
    const url = new URL(path,base);
    if (url.origin === base.origin && url.pathname.startsWith(base.pathname)) {
      url.searchParams.set('aoi',state.aoi);
      url.searchParams.set('profile',state.contentProfile);
      if (state.selectedItem?.origin === 'public' && state.renderedContext?.aoi === state.aoi) {
        url.searchParams.set('item',state.selectedItem.id);
      }
      return [{href:url.href,label}];
    }
  }
  return [{unavailable:action === 'unity' ? 'Unity companion unavailable for this release.' : 'Walkthrough unavailable for this release.'}];
}

export function mountProductionWorkbench({canvas, config, profileInfo, loadContext, resize, fit, cancelFit, dispose, view, pick,
  updateScene, projectSelection, setDisplay, retryChunk, updateReplay, attachXr, loadAnalysis, getStation, observeEvidence, runBenchmark,readScale,assetScale}) {
  const {aoi,aois,contexts} = config ?? {};
  if (!aoi || !aois || !Object.hasOwn(aois,aoi)) throw new Error('Hosted places unavailable');
  const base = new URL('.',document.baseURI);
  const assetBase = new URL('data/entities/',base);
  let previewRows;
  async function loadPreview(item,{signal}) {
    if (item.origin !== 'public' || !item.details?.assetId) return null;
    if (!previewRows) {
      const catalog = await json(assetBase,'library.json',{signal});
      if (!Array.isArray(catalog.entities)) throw new Error('Asset preview catalog unavailable');
      previewRows = catalog.entities;
    }
    const row = previewRows.find(entry => entry.id === item.details.assetId &&
      (item.revision == null || entry.version === item.revision));
    if (!row?.thumbnail) return null;
    return {url:assetUrl(assetBase,row.thumbnail).href,alt:`${item.details.assetName ?? item.details.name} from the asset library`,
      caption:'Published asset preview'};
  }
  const release = config.evidence === true ? createReleaseTransport(base,{sourceCommit:config.sourceCommit ?? null}) : null;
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
    name:config.portfolio ? 'Terrain Workbench' : 'Terrain workbench',compactName:'Terrain',sourceLabel:'USGS elevation',compactSourceLabel:'USGS terrain in 3D',
    sceneDescription:config.portfolio ? 'Explore real landscapes, inspect the 3D assets, and see what changes when you lower the geometry budget.' :
      'Explore how public elevation data becomes interactive terrain.',
    compactSceneDescription:config.portfolio ? 'Explore real terrain, inspect 3D assets, and compare detail budgets.' :
      'Terrain from USGS elevation.',loadPreview,
    guideOptions:{manual:config.portfolio === true,includeVideo:Boolean(config.walkthrough_path),includeUnity:!config.portfolio || Boolean(config.unity_path),actions:(action,state) => guideActions(action,config,base,state)},
    assetScale,runBenchmark:runBenchmark ? options => runBenchmark({...options,projectBase:base}) : undefined,
    bridge:{resize,fit,cancelFit,dispose,view,pick,updateScene,projectSelection,retryChunk,updateReplay,loadAnalysis,getStation,observeEvidence,readScale,async loadContext(request,{signal,publish}) {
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
        attach(args) {
          cancelFit?.();
          return attachXr({...args,getState,dispatch,exit:()=>xr.exit(),overlay:overlay.tools});
        },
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
        getTreatment:display.getTreatment,
        useDimBackdrop:() => display.setBackdrop('dim'),
        focusEntry:entry.focusEntry,
        destroy() {entry.destroy(); void xr.destroy().finally(() => overlay.root.remove());},
      };
    },
    extraPages({selectItem,getState,openBenchmark,openEvidenceSection}) {
      const assets = createAssetsPage({projectBase:base,selectItem(item) {
        const state = getState();
        if (state.selectedItem?.details?.assetId === item.id ||
            !state.selectableItems.some(entry => entry.id === item.id && entry.origin === item.origin)) return;
        selectItem(item);
      },
        loadBlenderEvidence:release?.loadBlenderEvidence,
        loadBlenderRecording:release?.loadBlenderRecording,
        loadRevisions:config.asset_revisions === true ? async ({signal}) => {
          const result = await json(base,'data/entities/revisions.json',{signal});
          if (result.schema !== 1 || !Array.isArray(result.assets)) throw new Error('Revision list unavailable');
          return result.assets;
        } : undefined});
      const evidence = createEvidencePage({projectBase:base,openEvidenceSection,
        reportPath:id => config.reports?.[id],portfolio:config.portfolio === true,
        unityPath:config.unity_path,videoPath:config.walkthrough_path,localBenchmarkAction:openBenchmark,
        loadWorkflow:config.asset_workflows === true ? ({signal}) => json(base,'data/workflows.json',{signal}) : undefined,
        loadEvidence:release?.loadEvidence,loadRelease:release?.loadRelease});
      return {assets:assets.element,evidence:evidence.element,openAsset:assets.open,revealEvidence:evidence.reveal,
        setGuideReturn:evidence.setGuideReturn,pauseGraphics:assets.pauseGraphics,destroy() {
          assets.destroy();
          evidence.destroy();
        },update(state,sceneData) {
        assets.update(state);
        evidence.update(state,sceneData);
      }};
    },
  });
  return {...app,ready:first,exitImmersive:()=>xr?.exit()};
}
