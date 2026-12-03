import {mountMediaPlayer} from './player.js';

const base=new URL('.',document.baseURI);
const query=new URL(location.href).searchParams;
const returnTo=new URL('report/',base);
for(const key of ['aoi','profile','item']){
  const value=query.get(key);
  if(value&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value))returnTo.searchParams.set(key,value);
}
const controller=new AbortController();
window.addEventListener('pagehide',()=>controller.abort(),{once:true});
mountMediaPlayer(document.getElementById('walkthrough'),{
  projectBase:base,returnTo:query.get('return')??returnTo.href,initialChapter:query.get('chapter'),signal:controller.signal});
