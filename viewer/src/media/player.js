const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const names = ['walkthrough.mp4','captions.vtt','poster.jpg','transcript.html','chapters.json'];

export function validateMedia(capture, chapters, contentId) {
  if (!hash(contentId) || capture?.schema !== 1 || capture.content_id !== contentId || capture.codec !== 'h264' ||
      capture.width !== 1920 || capture.height !== 1080 || !Number.isFinite(capture.duration_seconds) ||
      capture.duration_seconds <= 0 || capture.duration_seconds > 180 ||
      !capture.files || Object.keys(capture.files).length !== names.length ||
      !names.every(name => hash(capture.files['media/'+name]))) throw new Error('Current walkthrough unavailable');
  if (chapters?.schema !== 1 || chapters.content_id !== contentId || !Array.isArray(chapters.chapters) ||
      !chapters.chapters.length || chapters.chapters.length > 20) throw new Error('Chapter index unavailable');
  const ids = new Set();
  let end = 0;
  for (const [index,chapter] of chapters.chapters.entries()) {
    if (!chapter || !/^[a-z][a-z0-9-]{0,63}$/.test(chapter.id) || ids.has(chapter.id) ||
        typeof chapter.title !== 'string' || !chapter.title.trim() || chapter.title.length > 120 ||
        !Number.isFinite(chapter.start) || !Number.isFinite(chapter.end) || chapter.start < end ||
        (index === 0 && chapter.start !== 0) || chapter.start >= chapter.end || chapter.end > capture.duration_seconds)
      throw new Error('Chapter timing unavailable');
    ids.add(chapter.id);end=chapter.end;
  }
  return {capture,chapters:chapters.chapters};
}

export function safeReturn(base, address) {
  const project = new URL(base),fallback = new URL('report/',project);
  if(typeof address !== 'string' || !address.trim())return fallback.href;
  try {
    const value = new URL(address,project);
    if (value.origin === project.origin && value.pathname.startsWith(project.pathname) &&
        !value.username && !value.password && !value.pathname.includes('/walkthrough/')) return value.href;
  } catch { /* Missing/foreign state returns to evidence. */ }
  return fallback.href;
}

function el(tag,text,attributes={}) {
  const node=document.createElement(tag);
  if(text)node.textContent=text;
  for(const [key,value] of Object.entries(attributes))node.setAttribute(key,value);
  return node;
}

export async function mountMediaPlayer(root,{projectBase,returnTo,initialChapter,signal,fetchImpl=fetch}={}) {
  const base=new URL(projectBase);
  if(!['http:','https:'].includes(base.protocol)||!base.pathname.endsWith('/')||base.search||base.hash||base.username||base.password)
    throw new Error('Invalid project base');
  const status=el('p','Checking walkthrough availability…',{role:'status','aria-live':'polite'});
  const back=el('a','Back to evidence',{href:safeReturn(base,returnTo)});
  root.replaceChildren(el('h1','Walkthrough'),back,status);
  let video,disposed=false;
  const dispose=()=>{disposed=true;signal?.removeEventListener('abort',dispose);
    if(video){video.pause();video.removeAttribute('src');video.load();}};
  signal?.addEventListener('abort',dispose,{once:true});
  try {
    async function json(path) {
      const response=await fetchImpl(new URL(path,base),{signal,mode:'same-origin'});
      if(!response.ok)throw new Error('Walkthrough metadata unavailable');
      const bytes=await response.arrayBuffer();
      if(bytes.byteLength>4*1024*1024)throw new Error('Walkthrough metadata too large');
      return {bytes,value:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))};
    }
    const [manifest,capture,chapterDoc]=await Promise.all([
      json('content-manifest.json'),json('media/capture.json'),json('media/chapters.json')]);
    const chaptersDigest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',chapterDoc.bytes))]
      .map(value=>value.toString(16).padStart(2,'0')).join('');
    if(disposed)return {dispose};
    const checked=validateMedia(capture.value,chapterDoc.value,manifest.value?.kind==='content'?manifest.value.content_id:null);
    if(checked.capture.files['media/chapters.json']!==chaptersDigest)throw new Error('Chapter index differs from the current capture');
    const selected=checked.chapters.find(chapter=>chapter.id===initialChapter);
    status.textContent=selected ? `Selected chapter: ${selected.title}. Silent video with captions.` :
      'Current release walkthrough. Silent video with captions.';
    video=el('video',null,{controls:'',preload:'none',playsinline:'',poster:new URL('media/poster.jpg',base),
      'aria-label':'Release walkthrough'});
    video.muted=true;
    const track=el('track',null,{kind:'captions',srclang:'en',label:'English',default:'',
      src:new URL('media/captions.vtt',base)});
    video.append(track);
    const captionToggle=el('button','Hide captions',{type:'button','aria-pressed':'true'});
    let captionsEnabled=true;
    function syncCaptions(){
      for(const textTrack of video.textTracks)textTrack.mode=captionsEnabled?'showing':'disabled';
      captionToggle.textContent=captionsEnabled?'Hide captions':'Show captions';
      captionToggle.setAttribute('aria-pressed',String(captionsEnabled));
    }
    track.addEventListener('load',syncCaptions);
    video.textTracks.addEventListener('addtrack',syncCaptions);
    captionToggle.addEventListener('click',()=>{captionsEnabled=!captionsEnabled;syncCaptions();});
    const play=el('button','Play walkthrough',{type:'button'});
    let pendingSeek=0;
    function setSeek(){if(video.readyState>=1){video.currentTime=pendingSeek;pendingSeek=0;}}
    video.addEventListener('loadedmetadata',setSeek);
    video.addEventListener('error',()=>{status.textContent='Video could not load. Retry playback or read the transcript.';play.textContent='Retry playback';});
    async function start(time=0) {
      if(disposed)return;
      pendingSeek=time;
      if(!video.hasAttribute('src'))video.src=new URL('media/walkthrough.mp4',base).href;
      else if(video.error)video.load();
      setSeek();
      try {await video.play();status.textContent='Playing silent walkthrough. Captions are available in the video controls.';}
      catch {status.textContent='Playback did not start. Use Play or read the transcript.';}
    }
    play.addEventListener('click',()=>start(video.hasAttribute('src') ? video.currentTime : selected?.start ?? 0));
    const nav=el('nav',null,{'aria-label':'Walkthrough chapters'}),list=el('ol');
    for(const chapter of checked.chapters){
      const item=el('li'),button=el('button',chapter.title,{type:'button'});
      if(chapter===selected)button.setAttribute('aria-current','true');
      button.addEventListener('click',()=>start(chapter.start));item.append(button);list.append(item);
    }
    nav.append(list);
    const transcriptUrl=new URL('media/transcript.html',base);
    transcriptUrl.searchParams.set('returnTo',safeReturn(base,returnTo));
    const links=el('p');links.append(el('a','Read transcript',{href:transcriptUrl}),
      document.createTextNode(' · '),el('a','Download video',{href:new URL('media/walkthrough.mp4',base),download:'walkthrough.mp4'}));
    root.append(play,captionToggle,video,nav,links,el('p','Release '+manifest.value.content_id,{class:'media-identity'}));
    return {dispose,video};
  } catch(error) {
    if(!disposed)status.textContent='Current walkthrough unavailable. The terrain, assets and evidence remain available.';
    return {dispose,error};
  }
}
