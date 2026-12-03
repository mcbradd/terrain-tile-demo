import assert from 'node:assert/strict';
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {validateMedia} from '../../viewer/src/media/player.js';
import {digest,inspectCandidate,projectBase,sha256} from './experience_identity.mjs';
import {launchStableBrowser,STABLE_BROWSERS} from './stable_browser.mjs';

const VIDEO = 'media/walkthrough.mp4';
const PLAYER = ['walkthrough/index.html','walkthrough/player.js','walkthrough/player.css','walkthrough/transcript.js'];
const CHAPTERS = ['purpose','asset-workflow','profile-tradeoffs','unity','operations','evidence'];
const timeout = 14000;
const round = value => Number(value.toFixed(3));

async function seek(page,time) {
  await page.locator('video').evaluate((video,time) => {
    video.pause();
    video.currentTime = time;
  },time);
  await page.waitForFunction(time => {
    const video = document.querySelector('video');
    return video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime-time) <= .08;
  },time,{timeout});
  return round(await page.locator('video').evaluate(video => video.currentTime));
}

async function nativeCaptions(page) {
  const video = page.locator('video');
  await page.waitForFunction(() => (document.querySelector('video').textTracks[0]?.cues?.length ?? 0) >= 2,null,{timeout});
  const cues = await video.evaluate(node => Array.from(node.textTracks[0].cues,
    ({startTime,endTime},index) => ({startTime,endTime,index})));
  const selected = [cues[0],cues.at(-1)];
  const observed = [];
  for (const cue of selected) {
    const start = cue.startTime + (cue.endTime - cue.startTime) / 4;
    await seek(page,start);
    await video.evaluate(node => node.play());
    await page.waitForFunction(({index,start}) => {
      const node = document.querySelector('video');
      const track = node.textTracks[0];
      return node.currentTime > start && [...track.activeCues].includes(track.cues[index]);
    },{index:cue.index,start},{timeout});
    const captured = await video.evaluate((node,index) => {
      const track = node.textTracks[0];
      const cue = track.cues[index];
      const active = [...track.activeCues].includes(cue);
      const time = node.currentTime;
      node.pause();
      return active ? {cue_index:index,text:cue.text,at_seconds:time} : null;
    },cue.index);
    assert.ok(captured,'Caption cue elapsed before the browser recorded it');
    observed.push({...captured,at_seconds:round(captured.at_seconds)});
  }
  return observed;
}

async function checkBrowser(name,base,media) {
  const browser = await launchStableBrowser(name);
  const version = browser.version();
  assert.match(version,/^\d+(?:\.\d+)+$/);
  const context = await browser.newContext({viewport:{width:1440,height:900},acceptDownloads:true});
  context.setDefaultTimeout(timeout);
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  const videoRequests = [];
  const videoUrl = new URL(VIDEO,base);
  const isVideo = url => url === videoUrl.href;
  const sameProject = address => {
    const url = new URL(address);
    return ['data:','blob:'].includes(url.protocol) || (url.origin === base.origin && url.pathname.startsWith(base.pathname));
  };
  const watch = page => {
    page.on('pageerror',error => errors.push(error.message));
    page.on('request',request => {
      const url = request.url();
      if (!sameProject(url)) errors.push('Out-of-project browser request '+url);
      if (isVideo(url)) requests.push(url);
    });
    page.on('response',response => {
      if (!isVideo(response.url()) || response.status() === 503) return;
      videoRequests.push({path:videoUrl.pathname,status:response.status(),
        mime:(response.headers()['content-type'] ?? '').split(';')[0]});
    });
  };
  watch(page);
  try {
    await page.goto(base.href);
    await page.getByRole('navigation',{name:'Workbench'}).waitFor();
    await page.waitForFunction(() => window.tilepipe?.frameSurface?.coverage === 'settled',null,{timeout});
    const defaultCount = requests.length;
    assert.equal(defaultCount,0,'The Scene made an unsolicited video request');

    await page.getByRole('button',{name:'Evidence',exact:true}).click();
    const launch = page.getByRole('link',{name:/Walkthrough and transcript/});
    await launch.waitFor();
    const {aoi,profile,item} = await page.evaluate(() => {
      const state = window.tilepipe.workbench.getState();
      const publicItems = state.selectableItems.filter(row => row.origin === 'public');
      const selected = publicItems.find(row => row.details?.assetId === 'ent_generator_portable_a') ?? publicItems[0];
      return {aoi:state.renderedContext.aoi,profile:state.renderedContext.contentProfile,item:selected?.id};
    });
    assert.ok(item,'A public scene selection is required for the walkthrough return check');
    const playerUrl = new URL(await launch.getAttribute('href'));
    assert.equal(playerUrl.origin,base.origin);
    assert.equal(playerUrl.pathname,new URL('walkthrough/',base).pathname);
    playerUrl.searchParams.set('aoi',aoi);
    playerUrl.searchParams.set('profile',profile);
    playerUrl.searchParams.set('item',item);
    await page.goto(playerUrl.href);
    const play = page.getByRole('button',{name:'Play walkthrough',exact:true});
    await play.waitFor();
    assert.equal(await page.locator('video').getAttribute('src'),null);
    assert.equal(await page.locator('video').getAttribute('preload'),'none');
    const beforeCount = requests.length;
    assert.equal(beforeCount,0,'Video requested before explicit playback');
    await play.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return video.readyState >= 2 && video.currentTime > 0 && !video.paused;
    },null,{timeout});
    const playback = await page.locator('video').evaluate(video => ({
      width:video.videoWidth,height:video.videoHeight,duration:video.duration,muted:video.muted,
    }));
    assert.equal(playback.width,1920);
    assert.equal(playback.height,1080);
    assert.equal(playback.muted,true);
    assert.ok(Math.abs(playback.duration-media.capture.duration_seconds) < .06,'Native video duration differs');

    const hide = page.getByRole('button',{name:'Hide captions',exact:true});
    await hide.focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('video').evaluate(video => video.textTracks[0].mode),'disabled');
    await page.getByRole('button',{name:'Show captions',exact:true}).press('Enter');
    assert.equal(await page.locator('video').evaluate(video => video.textTracks[0].mode),'showing');
    const captions = await nativeCaptions(page);

    const duration = playback.duration;
    const tolerance = Math.min(1,duration/10);
    const seekSeconds = {beginning:await seek(page,tolerance/3),middle:await seek(page,duration/2),
      end:await seek(page,duration-tolerance/3)};
    const chapter = media.chapters[1];
    const chapterButton = page.getByRole('navigation',{name:'Walkthrough chapters'}).getByRole('button',
      {name:chapter.title,exact:true});
    await chapterButton.focus();
    await chapterButton.press('Enter');
    await page.waitForFunction(time => {
      const video = document.querySelector('video');
      return !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime-time) < .20;
    },chapter.start,{timeout});
    seekSeconds.chapter = round(await page.locator('video').evaluate(video => {
      video.pause();
      return video.currentTime;
    }));
    assert.ok(Math.abs(seekSeconds.chapter-chapter.start) <= .25);
    assert.ok(seekSeconds.beginning <= tolerance && Math.abs(seekSeconds.middle-duration/2) <= tolerance &&
      duration-seekSeconds.end <= tolerance);

    const download = page.getByRole('link',{name:'Download video',exact:true});
    const artifact = page.waitForEvent('download');
    await download.press('Enter');
    const saved = await artifact;
    assert.equal(saved.url(),videoUrl.href);
    assert.equal(saved.suggestedFilename(),'walkthrough.mp4');
    assert.equal(sha256(await readFile(await saved.path())),media.capture.files[VIDEO]);

    const expectedBack = new URL('report/',base);
    expectedBack.search = new URLSearchParams({aoi,profile,item}).toString();
    const transcriptLink = page.getByRole('link',{name:'Read transcript',exact:true});
    const transcriptUrl = new URL('media/transcript.html',base);
    transcriptUrl.searchParams.set('returnTo',expectedBack.href);
    assert.equal(await transcriptLink.getAttribute('href'),transcriptUrl.href);
    await transcriptLink.press('Enter');
    await page.waitForURL(transcriptUrl.href);
    await page.getByRole('heading',{level:1}).waitFor();
    for (const {id} of media.chapters) {
      const anchor = page.locator('a[href="#'+id+'"]').first();
      await anchor.focus();
      assert.equal(await anchor.evaluate(node => document.activeElement === node),true);
      await page.keyboard.press('Enter');
      await page.waitForURL(transcriptUrl.href+'#'+id);
      await page.locator('#'+id).waitFor();
    }

    const transcriptBack = page.getByRole('link',{name:'Back to walkthrough',exact:true});
    const returnedPlayer = new URL('walkthrough/',base);
    returnedPlayer.searchParams.set('return',expectedBack.href);
    await page.waitForFunction(href => document.querySelector('#back-to-walkthrough')?.href === href,returnedPlayer.href,{timeout});
    await transcriptBack.press('Enter');
    await page.waitForURL(returnedPlayer.href);
    const back = page.getByRole('link',{name:'Back to evidence',exact:true});
    assert.equal(await back.getAttribute('href'),expectedBack.href);
    await back.press('Enter');
    await page.getByRole('heading',{name:'Evidence',exact:true}).waitFor();
    assert.equal(await page.getByRole('combobox',{name:'Place',exact:true}).inputValue(),aoi);
    assert.equal(new URL(page.url()).searchParams.get('profile'),profile);
    await page.waitForFunction(item => {
      const state = window.tilepipe?.workbench?.getState();
      return state?.renderedContext?.coverage === 'settled' && state.selectedItem?.id === item;
    },item,{timeout});

    await page.goto(playerUrl.href);
    await play.waitFor();
    let failures = 0;
    const rejectMedia = route => {
      failures++;
      return route.fulfill({status:503,headers:{'cache-control':'no-store'}});
    };
    await page.route(videoUrl.href,rejectMedia);
    await play.press('Enter');
    const retry = page.getByRole('button',{name:'Retry playback',exact:true});
    await retry.waitFor();
    await transcriptLink.waitFor();
    assert.ok(failures > 0);
    await page.unroute(videoUrl.href,rejectMedia);
    await retry.press('Enter');
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return !video.error && !video.paused && video.currentTime > 0 && video.readyState >= 2;
    },null,{timeout});

    assert.ok(videoRequests.length && videoRequests.every(row => [200,206].includes(row.status) && row.mime === 'video/mp4'));
    const fetched = {};
    for (const [path,expected] of Object.entries(media.capture.files)) {
      const response = await context.request.get(new URL(path,base).href,{maxRedirects:0,timeout});
      assert.equal(response.url(),new URL(path,base).href);
      assert.equal(response.status(),200);
      fetched[path] = sha256(await response.body());
      await response.dispose();
      assert.equal(fetched[path],expected,'Browser fetched bytes differ: '+path);
    }
    assert.deepEqual(errors,[]);
    return {name,channel:'stable',version,default_video_requests:defaultCount,before_play_video_requests:beforeCount,
      video_requests:videoRequests,fetched_sha256:fetched,seek_seconds:seekSeconds,captions_observed:captions,
      checks:{muted:true,captions_toggle:true,transcript_keyboard:true,download:true,return_context:true,
        retry_recovered:true,same_origin:true},errors};
  } finally {
    await browser.close();
  }
}

export async function checkPlayback({candidate,address,manifestSha,sourceSha,browsers=STABLE_BROWSERS,fixture=false}) {
  const base = projectBase(address);
  if (!fixture && (!digest(manifestSha) || [...browsers].sort().join() !== [...STABLE_BROWSERS].sort().join())) {
    throw new Error('Playback acceptance requires the independently frozen manifest digest and all three stable channels');
  }
  const identity = await inspectCandidate(candidate,base,{expectedManifestSha:manifestSha,expectedSourceCommit:sourceSha,requiredRuntime:PLAYER});
  const [capture,chapterDoc] = await Promise.all(['media/capture.json','media/chapters.json'].map(async path =>
    JSON.parse((await identity.served(path)).toString('utf-8'))));
  const media = validateMedia(capture,chapterDoc,identity.contentId);
  if (media.chapters.length < 2 || (!fixture && media.chapters.map(row => row.id).join() !== CHAPTERS.join())) {
    throw new Error('Walkthrough chapter set differs');
  }
  for (const [path,value] of Object.entries(capture.files)) {
    assert.equal(sha256(await identity.read(path)),value,'Assembled media digest differs: '+path);
  }
  const records = [];
  const failures = [];
  for (const name of browsers) {
    try {
      const record = await checkBrowser(name,base,media);
      console.log(name+' '+record.version+' playback PASS');
      records.push(record);
    } catch (error) {
      console.error(name+' playback FAIL: '+error.stack);
      failures.push({name,error:error.message});
    }
  }
  if (failures.length) throw new Error('Playback gate failed: '+JSON.stringify(failures));
  return {schema:1,kind:fixture ? 'walkthrough-playback-fixture' : 'candidate-walkthrough-playback',
    content_id:identity.contentId,source_sha:identity.sourceCommit,files:capture.files,browsers:records};
}

async function main() {
  const {values} = parseArgs({options:{candidate:{type:'string'},'base-url':{type:'string'},
    'content-manifest-sha256':{type:'string'},'source-sha':{type:'string'},out:{type:'string'},browsers:{type:'string'},fixture:{type:'boolean'}}});
  if (!values.candidate || !values['base-url'] || !values.out) throw new Error('Use --candidate, --base-url and --out');
  const browsers = values.browsers?.split(',') ?? STABLE_BROWSERS;
  if (!browsers.length || new Set(browsers).size !== browsers.length || browsers.some(name => !STABLE_BROWSERS.includes(name))) {
    throw new Error('Invalid browser channels');
  }
  const candidate = await realpath(values.candidate);
  const output = resolve(values.out);
  const outside = path => {
    const rel = relative(candidate,path);
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+sep))) {
      throw new Error('Playback receipt must be outside candidate');
    }
  };
  outside(output);
  await mkdir(dirname(output),{recursive:true});
  const parent = await realpath(dirname(output));
  outside(parent);
  const receipt = await checkPlayback({candidate,address:values['base-url'],manifestSha:values['content-manifest-sha256'],
    sourceSha:values['source-sha'],browsers,fixture:values.fixture});
  await writeFile(output,JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {console.error(error.message);process.exitCode=1;});
}
