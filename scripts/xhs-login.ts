import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const XHS_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish';

const CHROME_CANDIDATES_FULL = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  default: [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/microsoft-edge',
  ],
};

function findChromeExecutable(): string | undefined {
  const override = process.env.XHS_BROWSER_CHROME_PATH?.trim();
  if (override && fs.existsSync(override)) return override;

  const candidates = process.platform === 'darwin' ? CHROME_CANDIDATES_FULL.darwin :
                    process.platform === 'win32' ? CHROME_CANDIDATES_FULL.win32 :
                    CHROME_CANDIDATES_FULL.default;

  for (const candidate of candidates || []) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function getDefaultProfileDir(): string {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'xhs-browser-profile');
}

async function main(): Promise<void> {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    console.error('Error: Chrome not found. Set XHS_BROWSER_CHROME_PATH env var.');
    console.log('Example: export XHS_BROWSER_CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"');
    process.exit(1);
  }

  const profileDir = getDefaultProfileDir();
  await mkdir(profileDir, { recursive: true });

  console.log(' launching Chrome...');
  console.log(`Profile: ${profileDir}`);
  console.log(`URL: ${XHS_PUBLISH_URL}`);
  console.log('');
  console.log('Please log in to Xiaohongshu in the browser window.');
  console.log('After logging in, close the browser window to exit.');
  console.log('');
  console.log('Press Ctrl+C to exit at any time.');

  spawn(chromePath, [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--start-maximized',
    XHS_PUBLISH_URL,
  ], { stdio: 'inherit' });
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
