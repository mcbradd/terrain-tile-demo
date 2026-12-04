import {readFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {chromium,firefox} from 'playwright';

export const STABLE_BROWSERS = Object.freeze(['chrome','edge','firefox']);

let firefoxAdapterInstalled = false;
async function installFirefoxAdapter() {
  if (firefoxAdapterInstalled) return;
  const {default:bundle} = await import('playwright-core/lib/coreBundle');
  const BrowserContext = bundle.server.BrowserContext;
  const newPage = BrowserContext.prototype.newPage;
  // The pinned Playwright BiDi delegate leaves touchscreen.tap empty. Send
  // the standard W3C press/release sequence through its existing Gecko session.
  BrowserContext.prototype.newPage = async function (...args) {
    const page = await newPage.apply(this,args);
    if (page.delegate.constructor.name !== 'BidiPage') return page;
    const raw = page.delegate.rawTouchscreen;
    const session = raw._session;
    if (this._options.hasTouch) {
      if (!session?.sessionId || typeof session.send !== 'function') {
        throw new Error('Pinned Firefox BiDi touch connection differs');
      }
      raw.tap = (progress,x,y) => progress.race(session.send('input.performActions',{
        context:session.sessionId,
        actions:[{type:'pointer',id:'terrain-touch',parameters:{pointerType:'touch'},actions:[
          {type:'pointerMove',x:Math.round(x),y:Math.round(y),duration:0,origin:'viewport'},
          {type:'pointerDown',button:0},{type:'pointerUp',button:0},
        ]}],
      }));
    }
    return page;
  };
  firefoxAdapterInstalled = true;
}

export async function launchStableBrowser(name,{software=false,coarse=false,reducedMotion,warp=false}={}) {
  if (!STABLE_BROWSERS.includes(name)) throw new Error('Unsupported stable browser '+name);
  const hostedSoftware = software && process.env.GITHUB_ACTIONS === 'true';
  const options = {headless:true,timeout:hostedSoftware ? 60000 : 20000};
  async function launch(engine, launchOptions) {
    try {
      return await engine.launch(launchOptions);
    } catch (error) {
      if (!hostedSoftware || error.name !== 'TimeoutError') throw error;
      console.error(`${name} startup timed out before browser checks began; retrying once`);
      return engine.launch(launchOptions);
    }
  }
  if (name !== 'firefox') {
    const args = warp ? ['--use-gl=angle','--use-angle=d3d11-warp'] :
      ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader'];
    return launch(chromium,{...options,channel:name === 'edge' ? 'msedge' : 'chrome',...(software ? {args} : {})});
  }
  const binary = process.env.TERRAIN_FIREFOX_BINARY;
  if (binary) {
    options.executablePath = resolve(binary);
    const channel = await readFile(join(dirname(options.executablePath),'defaults','pref','channel-prefs.js'),'utf-8');
    if (!/pref\("app\.update\.channel",\s*"release"\)/.test(channel)) {
      throw new Error('TERRAIN_FIREFOX_BINARY must identify an installed Mozilla release-channel binary');
    }
  }
  if (coarse) {
    await installFirefoxAdapter();
    options.firefoxUserPrefs = {'ui.primaryPointerCapabilities':1,'ui.allPointerCapabilities':1,
      'dom.w3c_touch_events.enabled':1};
  }
  if (software && process.env.TERRAIN_FIREFOX_WARP === '1') {
    if (process.platform !== 'win32') throw new Error('Firefox WARP requires Windows');
    options.firefoxUserPrefs = {...options.firefoxUserPrefs,
      'webgl.angle.force-warp':true,'webgl.force-enabled':true};
  }
  if (reducedMotion !== undefined) {
    options.firefoxUserPrefs = {...options.firefoxUserPrefs,'ui.prefersReducedMotion':reducedMotion ? 1 : 0};
  }
  return launch(firefox,{...options,channel:'moz-firefox',args:['-no-remote','-new-instance']});
}
