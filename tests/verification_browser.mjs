export async function launchBrowser(name = 'chromium', { software = false, headless = true } = {}) {
  if (process.env.EXPERIENCE_STABLE === '1') {
    const {launchStableBrowser} = await import('../tools/release/stable_browser.mjs');
    try {
      const browser = await launchStableBrowser(name,{software});
      console.log('Browser: ' + name + ' ' + browser.version());
      return browser;
    } catch (error) {
      console.error('Stable browser setup failed: ' + error.message);
      return null;
    }
  }
  let playwright;
  try {
    playwright = await import('playwright');
  } catch (error) {
    console.error('Browser setup failed: Playwright unavailable: ' + error.message);
    return null;
  }
  const options = {
    chromium: [undefined, 'chrome', 'msedge'], chrome: ['chrome'], edge: ['msedge'], firefox: [undefined],
  };
  if (!Object.hasOwn(options, name)) throw new Error('Unknown browser ' + name);
  const engine = name === 'firefox' ? playwright.firefox : playwright.chromium;
  const args = software && name !== 'firefox'
    ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : [];
  const errors = [];
  for (const channel of options[name]) {
    try {
      const browser = await engine.launch({ headless, args, ...(channel ? { channel } : {}) });
      console.log('Browser: ' + (channel ?? name) + ' ' + browser.version());
      return browser;
    } catch (error) {
      errors.push((channel ?? name) + ': ' + error.message);
    }
  }
  console.error('Browser setup failed: ' + errors.join('\n'));
  return null;
}
