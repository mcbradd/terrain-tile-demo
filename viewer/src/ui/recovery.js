import {button, element, status} from './components/controls.js';

function recoveryLink(base,path,label) {
  if (typeof path !== 'string' || !path) return '';
  const dest = new URL(path,base);
  if (dest.origin !== base.origin || !dest.pathname.startsWith(base.pathname)) return '';
  return element('a',{href:dest.href},label);
}

export function showWorkbenchRecovery({base = new URL('.',document.baseURI), config, title, note, retry, back, poster = true}) {
  document.getElementById('startup')?.setAttribute('hidden','');
  document.getElementById('fallback')?.remove();
  const headline = element('h1',{tabindex:'-1'},title);
  const posterNode = element('img',{src:new URL('assets/fallback.jpg',base).href,
    alt:'Still view of USGS terrain on the terrain workbench table',width:900,height:506});
  posterNode.addEventListener('error',() => posterNode.remove(),{once:true});
  const nav = element('nav',{class:'wb-tool-group','aria-label':'Recovery routes'},
    retry ? button('Retry graphics',retry,{variant:'primary'}) : '',back ? button('Reload workbench',back) : '',
    recoveryLink(base,config?.walkthrough_path,'Watch walkthrough and read transcript'),
    recoveryLink(base,config?.reports?.[config?.aoi],'Read technical evidence'),
    recoveryLink(base,'library/catalog.html','Browse the static asset catalog'));
  const recovery = element('main',{id:'fallback',class:'wb-fallback'},headline,
    element('p',{role:'status'},note),...(poster ? [posterNode] : []),nav);
  document.body.append(recovery);
  headline.focus();
  return {element:recovery,update(message) {
    recovery.querySelector('[role="status"]').replaceChildren(status('loading',message));
  }, close() {recovery.remove();}};
}
