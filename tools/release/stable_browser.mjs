import {readFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {chromium,firefox} from 'playwright';

export const STABLE_BROWSERS = Object.freeze(['chrome','edge','firefox']);

export async function launchStableBrowser(name,{software=false}={}) {
  if (!STABLE_BROWSERS.includes(name)) throw new Error('Unsupported stable browser '+name);
  const options = {headless:true,timeout:20000};
  if (name !== 'firefox') {
    return chromium.launch({...options,channel:name === 'edge' ? 'msedge' : 'chrome',
      ...(software ? {args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']} : {})});
  }
  const binary = process.env.TERRAIN_FIREFOX_BINARY;
  if (binary) {
    options.executablePath = resolve(binary);
    const channel = await readFile(join(dirname(options.executablePath),'defaults','pref','channel-prefs.js'),'utf-8');
    if (!/pref\("app\.update\.channel",\s*"release"\)/.test(channel)) {
      throw new Error('TERRAIN_FIREFOX_BINARY must identify an installed Mozilla release-channel binary');
    }
  }
  return firefox.launch({...options,channel:'moz-firefox',args:['-no-remote','-new-instance']});
}
