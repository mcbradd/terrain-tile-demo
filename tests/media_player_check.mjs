import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {launchBrowser} from './verification_browser.mjs';
const base=new URL(process.argv[2]??'http://127.0.0.1:8000/');
const id='a'.repeat(64),body=await readFile('build/audit/W11.2/fixture/fixture.mp4');
const chapters={schema:1,content_id:id,chapters:[{id:'intro',title:'Introduction',start:0,end:.5},
  {id:'fixture',title:'Test fixture',start:.5,end:2}]};
const files=Object.fromEntries(['walkthrough.mp4','captions.vtt','poster.jpg','transcript.html','chapters.json'].map(n=>['media/'+n,id]));
files['media/chapters.json']=createHash('sha256').update(JSON.stringify(chapters)).digest('hex');
const capture={schema:1,content_id:id,codec:'h264',width:1920,height:1080,duration_seconds:2,files};
const bundle=await build({entryPoints:['viewer/src/media/player.js'],bundle:true,write:false,format:'iife',globalName:'MediaPlayer'});
const browser=await launchBrowser('chromium');
if(!browser)throw new Error('Required browser unavailable');
try{
  const page=await browser.newPage({viewport:{width:390,height:844}});
  let mp4=0;
  await page.route(base.href+'**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('.mp4')){mp4++;await route.fulfill({contentType:'video/mp4',body});}
    else if(path.endsWith('content-manifest.json'))await route.fulfill({json:{kind:'content',content_id:id}});
    else if(path.endsWith('capture.json'))await route.fulfill({json:capture});
    else if(path.endsWith('chapters.json'))await route.fulfill({json:chapters});
    else if(path.endsWith('.vtt'))await route.fulfill({contentType:'text/vtt',body:await readFile('build/audit/W11.2/fixture/fixture.vtt')});
    else await route.fulfill({contentType:'text/html',body:'<main id="player"></main>'});
  });
  await page.goto(base.href+'walkthrough/');
  await page.evaluate(bundle.outputFiles[0].text);
  await page.evaluate(async base=>{window.player=await MediaPlayer.mountMediaPlayer(document.querySelector('main'),
    {projectBase:base,initialChapter:'fixture'});},base.href);
  assert.equal(mp4,0);
  assert.equal(await page.getByRole('button',{name:'Test fixture'}).getAttribute('aria-current'),'true');
  await page.getByRole('button',{name:'Play walkthrough'}).click();
  await page.waitForFunction(()=>document.querySelector('video').currentTime>=.5);
  assert.ok(mp4>0);
  assert.equal(await page.locator('track').getAttribute('kind'),'captions');
  await page.getByRole('button',{name:'Hide captions'}).click();
  assert.equal(await page.locator('video').evaluate(v=>v.textTracks[0].mode),'disabled');
  await page.getByRole('button',{name:'Show captions'}).click();
  assert.equal(await page.locator('video').evaluate(v=>v.textTracks[0].mode),'showing');
  assert.equal(await page.getByRole('link',{name:'Back to evidence'}).getAttribute('href'),new URL('report/',base).href);
  await page.evaluate(()=>window.player.dispose());
  assert.equal(await page.locator('video').getAttribute('src'),null);
  const beforeMismatch=mp4;
  await page.route(new URL('media/chapters.json',base).href,route=>route.fulfill({json:{
    ...chapters,chapters:[{...chapters.chapters[0],end:.75},{...chapters.chapters[1],start:.75}],
  }}));
  await page.evaluate(async base=>{window.player=await MediaPlayer.mountMediaPlayer(document.querySelector('main'),
    {projectBase:base,initialChapter:'fixture'});},base.href);
  assert.equal(await page.getByRole('button',{name:'Play walkthrough'}).count(),0);
  assert.equal(mp4,beforeMismatch);
  console.log('Real fixture playback, on-demand request, captions, return and disposal passed');
}finally{await browser.close();}
