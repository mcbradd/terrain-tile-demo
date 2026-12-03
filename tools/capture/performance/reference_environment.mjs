import {execFile} from 'node:child_process';
import {platform} from 'node:os';
import {promisify} from 'node:util';

const run = promisify(execFile);
const softwareName = /swiftshader|llvmpipe|software|warp|microsoft basic render/i;
const isPciId = value => Number.isInteger(value) && value > 0 && value < 0xffff;

// Keep the workbench controls in the viewport. The observed scene buffer is
// a separate load and must match the dimensions of this versioned layout.
export const REFERENCE_LAYOUT = Object.freeze({
  viewport:Object.freeze({width:1920,height:1080,dpr:1}),
  drawingBuffer:Object.freeze({width:1600,height:885,dpr:1}),
});

export async function deviceEvidence(browser) {
  const session = await browser.newBrowserCDPSession();
  let gpu;
  try {
    ({gpu} = await session.send('SystemInfo.getInfo'));
  } finally {
    await session.detach();
  }
  const devices = gpu.devices.map(({vendorId,deviceId,vendorString,deviceString,driverVersion}) =>
    ({vendorId,deviceId,vendorString,deviceString,driverVersion}));
  return {
    devices, webgl:gpu.featureStatus?.webgl ?? null,
    softwareRendering:gpu.auxAttributes?.softwareRendering ?? null,
    glRenderer:gpu.auxAttributes?.glRenderer ?? null,
  };
}

export async function displayEvidence() {
  if (platform() !== 'win32') return [];
  const command = "$ErrorActionPreference='Stop'; $active=Get-CimInstance Win32_VideoController | "
    + "Where-Object { $_.CurrentHorizontalResolution -gt 0 -and $_.CurrentVerticalResolution -gt 0 } | "
    + "Select-Object Name,PNPDeviceID,CurrentRefreshRate,CurrentHorizontalResolution,CurrentVerticalResolution; "
    + "ConvertTo-Json -InputObject @($active) -Compress";
  const {stdout} = await run('powershell.exe', ['-NoProfile','-NonInteractive','-Command',command],
    {windowsHide:true,timeout:15000});
  return JSON.parse(stdout).map(controller => {
    const pci = /VEN_([\da-f]{4})&DEV_([\da-f]{4})/i.exec(controller.PNPDeviceID ?? '');
    return {
      vendorId:pci ? Number.parseInt(pci[1],16) : null,
      deviceId:pci ? Number.parseInt(pci[2],16) : null,
      name:controller.Name, refreshHz:controller.CurrentRefreshRate,
      width:controller.CurrentHorizontalResolution,height:controller.CurrentVerticalResolution,
    };
  });
}

export function qualifyReference({device,displays,idle,observed}, layout = REFERENCE_LAYOUT) {
  const primary = device?.devices?.[0];
  const display = displays?.length === 1 ? displays[0] : null;
  const hardware = isPciId(primary?.vendorId) && isPciId(primary?.deviceId) &&
    device.webgl === 'enabled' && device.softwareRendering !== true &&
    typeof device.glRenderer === 'string' && observed.rendererSource === 'unmasked-webgl' &&
    device.glRenderer === observed.renderer && !softwareName.test(observed.renderer) &&
    display?.vendorId === primary.vendorId && display?.deviceId === primary.deviceId;
  const cadence = idle?.foreground === true && Math.abs(idle.refreshHz - 60) < 1 &&
    (display?.refreshHz === 59 || display?.refreshHz === 60);
  const matches = (actual, expected) => Object.entries(expected).every(([name,value]) => actual?.[name] === value);
  return {
    hardware,cadence, viewport:matches(observed,layout.viewport),
    drawingBuffer:matches(observed.drawingBuffer,layout.drawingBuffer),
    foreground:observed.visibility === 'visible' && observed.hasFocus === true,
  };
}
