import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {PROFILES} from '../tools/capture/performance/workloads.mjs';

const source = fileURLToPath(new URL('../viewer/src/', import.meta.url));
const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css'};

async function browserFixture(t) {
  const playwright = await import(process.env.UI_PLAYWRIGHT_MODULE ?? 'playwright');
  const browser = await playwright.chromium.launch(process.env.UI_BROWSER_CHANNEL
    ? {channel: process.env.UI_BROWSER_CHANNEL} : {});
  t.after(() => browser.close());
  const server = createServer(async (request, response) => {
    const path = resolve(source, `.${new URL(request.url, 'http://localhost').pathname}`);
    if (relative(source, path).startsWith('..') || !Object.hasOwn(mime, extname(path))) {
      response.writeHead(404).end();
      return;
    }
    try {
      const bytes = await readFile(path);
      response.writeHead(200, {'Content-Type': mime[extname(path)]}).end(bytes);
    }
    catch { response.writeHead(404).end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {browser, url: `http://127.0.0.1:${server.address().port}/ui/gallery.html`};
}

async function openGallery(browser, url, options = {}) {
  const page = await browser.newPage(options);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.locator('.wb-context').waitFor();
  return {page, errors};
}

test('gallery applies the responsive workbench rules and keeps detail recovery reachable', async t => {
  const {browser, url} = await browserFixture(t);
  const {page, errors} = await openGallery(browser, url, {viewport: {width: 1440, height: 900}});
  const shell = page.locator('#component-gallery');
  const canvas = page.locator('canvas');
  const layers = page.getByRole('button', {name: 'Layers'});
  const panel = page.getByRole('complementary', {name: 'Scene controls'});
  for (const [width, height, type] of [[1440, 900, 'wide'], [2048, 993, 'wide'], [1280, 720, 'wide'],
    [1024, 768, 'medium'], [768, 1024, 'medium'], [390, 844, 'phone'], [320, 568, 'phone'], [844, 390, 'medium']]) {
    await page.setViewportSize({width, height});
    await page.waitForFunction(expected => document.getElementById('component-gallery').dataset.layout === expected, type);
    await canvas.waitFor();
    const rect = await canvas.boundingBox();
    if (type === 'wide') assert.ok(rect.width >= width * .65);
    if (type === 'phone' && rect.height < height * .50) {
      const details = await shell.evaluate(node => Object.fromEntries([
        '.wb-context', '.wb-workspace', '.wb-scene-title', '.wb-scene-controls', '.wb-status-bar', '.wb-nav',
      ].map(selector => [selector, node.querySelector(selector).getBoundingClientRect().height])));
      assert.fail(`${width}×${height}: terrain height ${rect.height}; ${JSON.stringify(details)}`);
    }
    if (type === 'medium') {
      const workspace = await page.locator('.wb-workspace').boundingBox();
      assert.ok(rect.width * rect.height >= workspace.width * workspace.height * .60);
    }
    assert.equal(await shell.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  }
  assert.equal(await shell.getAttribute('data-detail'), 'focused');
  assert.equal(await panel.isVisible(), false);
  await layers.click();
  assert.equal(await canvas.isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Back');
  await page.keyboard.press('Escape');
  await canvas.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Layers');

  await page.setViewportSize({width: 390, height: 844});
  await page.waitForFunction(() => document.getElementById('component-gallery').dataset.detail === 'sheet');
  await layers.click();
  assert.ok((await panel.boundingBox()).height <= Math.floor(844 * .45));
  assert.equal(await layers.isVisible(), false);
  await page.getByRole('button', {name: 'Close', exact: true}).click();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Layers');
  assert.deepEqual(errors, []);
  await page.close();
});

test('gallery demonstrates real keyboard controls, independent axes, fixture recovery and semantic contrast', async t => {
  const {browser, url} = await browserFixture(t);
  const {page, errors} = await openGallery(browser, url, {viewport: {width: 1440, height: 900}, hasTouch: true});
  const baseMaps = page.getByRole('group', {name: 'Base map'});
  const terrain = baseMaps.getByRole('radio', {name: 'Terrain'});
  await terrain.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await baseMaps.getByRole('radio', {name: 'Slope'}).isChecked(), true);
  await page.getByRole('checkbox', {name: 'Streams'}).check();
  const profileOptions = await page.getByLabel('Content budget').locator('option').evaluateAll(options =>
    options.map(option => option.value).sort());
  assert.deepEqual(profileOptions, [...PROFILES].sort());
  await page.getByLabel('Display preview').selectOption('optical-additive');
  await page.getByLabel('Content budget').selectOption('mobile_ar');
  assert.equal(await page.getByLabel('Display preview').inputValue(), 'optical-additive');
  assert.equal(await baseMaps.getByRole('radio', {name: 'Slope'}).isChecked(), true);
  assert.equal(await page.getByRole('checkbox', {name: 'Streams'}).isChecked(), true);
  assert.ok((await page.getByRole('button', {name: 'Fit'}).boundingBox()).height >= 44);
  await page.getByLabel('Place').selectOption('st_helens_01');
  await page.getByText('Loading Mount St. Helens fixture').waitFor();
  await page.getByRole('heading', {name: 'Mount St. Helens'}).waitFor();

  for (const theme of ['dark', 'light']) {
    await page.getByLabel('Theme').selectOption(theme);
    const contrast = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const px = key => style.getPropertyValue(`--wb-${key}`).trim();
      const luminance = color => {
        const rgb = color.slice(1).match(/../g).map(x => parseInt(x, 16) / 255)
          .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
        return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
      };
      const ratio = (a, b) => {
        const values = [luminance(px(a)), luminance(px(b))].sort((a, b) => b - a);
        return (values[0] + .05) / (values[1] + .05);
      };
      const backings = ['canvas', 'surface', 'raised'];
      return {
        text: Math.min(...backings.flatMap(bg => ['text', 'muted', 'warning', 'failure', 'success', 'accent']
          .map(role => ratio(role, bg))), ratio('accent', 'accent-ink')),
        controls: Math.min(...backings.flatMap(bg => ['control-border', 'accent'].map(role => ratio(role, bg)))),
      };
    });
    assert.ok(contrast.text >= 4.5, `${theme} text: ${contrast.text}`);
    assert.ok(contrast.controls >= 3, `${theme} controls: ${contrast.controls}`);
  }

  await page.getByRole('button', {name: 'Assets', exact: true}).click();
  await page.getByRole('button', {name: 'Inspect generator'}).click();
  await page.getByText('Show full digest').click();
  await page.getByText('2d119ed9e0e4ab583a3053afa47dd012ee5634fcb39d8abba86d805806942ee3').waitFor();
  await page.getByRole('button', {name: 'Evidence', exact: true}).click();
  await page.getByText('Track stale').waitFor();
  assert.equal(await page.getByRole('button', {name: 'Export observation'}).isDisabled(), true);
  await page.getByRole('button', {name: 'Show failure'}).click();
  await page.getByText('Validation failed').waitFor();
  await page.getByRole('button', {name: 'Show recovery'}).click();
  await page.getByText('Corrected fixture state').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Show failure');
  await page.getByRole('button', {name: 'Scene', exact: true}).click();
  await page.setViewportSize({width: 320, height: 568});
  await page.waitForFunction(() => document.getElementById('component-gallery').dataset.layout === 'phone');
  assert.ok((await page.locator('canvas').boundingBox()).height >= 568 * .50);
  const layers = page.getByRole('button', {name: 'Layers'});
  assert.ok((await layers.boundingBox()).height >= 44);
  await layers.click();
  await page.getByRole('group', {name: 'View', exact: true}).getByRole('radio', {name: 'Top'}).check();
  assert.deepEqual(errors, []);
  await page.close();
});
