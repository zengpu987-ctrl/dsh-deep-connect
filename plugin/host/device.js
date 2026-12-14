/**
 * Deep Connect — what kind of machine this is.
 *
 * The device list used to show only the name the user typed. V5 wants the model
 * and the date the device was added, so every machine has to describe itself.
 * Detection is best-effort and must never delay or fail the plugin: a missing
 * `sysctl`, a stripped-down container or a Windows box without PowerShell still
 * yields the CPU string or the bare platform instead of throwing.
 *
 * @module dsh-deep-connect/device
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { arch, cpus, platform, release } from 'node:os';

/** Run a small read-only command with a hard timeout; answer '' on any failure. */
function run(binary, args, timeout = 1200) {
  return new Promise((resolve) => {
    try {
      execFile(binary, args, { timeout, windowsHide: true, maxBuffer: 64 * 1024 }, (error, stdout) => {
        resolve(error ? '' : String(stdout ?? '').trim());
      });
    } catch {
      resolve('');
    }
  });
}

/** The CPU brand string Node exposes, or ''. */
function cpuModel() {
  try {
    return String(cpus()?.[0]?.model ?? '').trim();
  } catch {
    return '';
  }
}

/** Read a small sysfs text file without failing. */
async function readText(path) {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return '';
  }
}

/**
 * Detect this machine's model, as a human-facing one-liner.
 *
 * The result is cached by the caller; `system_profiler` is deliberately not
 * used because it can take several seconds and this runs at every boot.
 * @returns {Promise<{model: string, platform: string}>} model and platform labels.
 */
export async function detectDeviceModel() {
  const architecture = arch();
  if (platform() === 'darwin') {
    const [hardware, chip, productVersion] = await Promise.all([
      run('sysctl', ['-n', 'hw.model']),
      run('sysctl', ['-n', 'machdep.cpu.brand_string']),
      run('sysctl', ['-n', 'kern.osproductversion']),
    ]);
    const parts = [chip || cpuModel(), hardware].filter((part) => part !== '');
    const model = parts.length > 0 ? parts.join(' · ') : 'Mac';
    const system = productVersion === '' ? `Darwin ${release()}` : `macOS ${productVersion}`;
    return { model, platform: `${system} · ${architecture}` };
  }
  if (platform() === 'win32') {
    const name = await run('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_ComputerSystem).Model']);
    const model = name || cpuModel() || 'Windows PC';
    return { model, platform: `Windows ${release()} · ${architecture}` };
  }
  if (platform() === 'linux') {
    const [vendor, product] = await Promise.all([
      readText('/sys/devices/virtual/dmi/id/sys_vendor'),
      readText('/sys/devices/virtual/dmi/id/product_name'),
    ]);
    const parts = [vendor, product].filter((part) => part !== '');
    return {
      model: parts.length > 0 ? parts.join(' ') : cpuModel() || 'Linux',
      platform: `Linux ${release()} · ${architecture}`,
    };
  }
  return { model: cpuModel() || platform(), platform: `${platform()} ${release()} · ${architecture}` };
}
