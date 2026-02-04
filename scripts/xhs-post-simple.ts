import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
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
  ],
  default: [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ],
};

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as any)?.port;
      server.close((err) => err ? reject(err) : resolve(port));
    });
  });
}

function findChrome(): string | undefined {
  for (const candidate of CHROME_CANDIDATES_FULL.darwin || []) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function getProfileDir(): string {
  return path.join(os.homedir(), '.local', 'share', 'xhs-browser-profile');
}

interface Options {
  title: string;
  content: string;
  images: string[];
  tags?: string[];
}

async function postToXhs(options: Options): Promise<void> {
  const { title, content, images, tags = [] } = options;

  console.log('Starting Xiaohongshu post...');

  // Check images exist
  for (const img of images) {
    if (!fs.existsSync(img)) {
      throw new Error(`Image not found: ${img}`);
    }
  }

  // Start Chrome
  const profileDir = getProfileDir();
  await mkdir(profileDir, { recursive: true });

  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found');

  const port = await getFreePort();
  console.log(`Launching Chrome on port ${port}...`);

  spawn(chrome, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--start-maximized',
    XHS_PUBLISH_URL,
  ], { stdio: 'ignore' });

  // Wait for Chrome debug port
  await sleep(5000);

  try {
    const wsResp = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!wsResp.ok) throw new Error('Chrome debug port not ready');

    const { webSocketDebuggerUrl } = await wsResp.json() as { webSocketDebuggerUrl: string };
    console.log('Connected to Chrome CDP');

    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise<void>((resolve) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => resolve());
    });

    // Simple CDP helper
    const sendCmd = <T = any>(method: string, params: any = {}): Promise<T> => {
      return new Promise((resolve, reject) => {
        const id = Date.now() + Math.random();
        const msg = JSON.stringify({ id, method, params });

        const handler = (e: MessageEvent) => {
          const data = JSON.parse(e.data);
          if (data.id === id) {
            ws.removeEventListener('message', handler);
            if (data.error) reject(new Error(data.error.message));
            else resolve(data.result);
          }
        };
        ws.addEventListener('message', handler);
        ws.send(msg);
      });
    };

    // Attach to page
    await sleep(2000);
    const { targetInfos } = await sendCmd('Target.getTargets');
    const page = targetInfos.find((t: any) => t.type === 'page' && t.url.includes('xiaohongshu'));

    if (!page) {
      console.log('Page not found, creating new one...');
      await sendCmd('Target.createTarget', { url: XHS_PUBLISH_URL });
      await sleep(3000);
    }

    // Get pages again after creating
    const { targetInfos: newTargets } = await sendCmd('Target.getTargets');
    const newPage = newTargets.find((t: any) => t.type === 'page' && t.url.includes('xiaohongshu'));
    const { sessionId } = await sendCmd('Target.attachToTarget', { targetId: newPage.targetId, flatten: true });

    await sendCmd('Runtime.enable', {}, { sessionId });
    await sendCmd('Page.enable', {}, { sessionId });

    // Wait for page to load
    await sleep(5000);

    // Check if we need login
    const loginCheck = await sendCmd<{ result: { value: boolean } }>('Runtime.evaluate', {
      expression: `document.querySelector('.login-btn') !== null || document.querySelector('.unlogin-mask') !== null`,
      returnByValue: true,
    }, { sessionId });

    if (loginCheck.result?.value) {
      console.log('⚠️  Not logged in. Please log in manually in the browser.');
      console.log('Press Ctrl+C to exit after logging in.');
      await sleep(120000);
      return;
    }

    console.log('✓ User is logged in');

    // Fill title
    console.log('Filling title...');
    const titleSuccess = await sendCmd<{ result: { value: boolean } }>('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = [
            'input[placeholder*="标题"]',
            '.title-input input',
            'textarea[placeholder*="标题"]'
          ];
          for (const sel of selectors) {
            const input = document.querySelector(sel);
            if (input) {
              input.focus();
              input.value = '';
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.value = ${JSON.stringify(title)};
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    console.log(titleSuccess.result?.value ? '✓ Title filled' : '✗ Title fill failed');
    await sleep(1500);

    // Fill content
    console.log('Filling content...');
    const fullContent = tags.length > 0
      ? `${content}\n\n${tags.map(tag => tag.startsWith('#') ? tag : `#${tag}`).join(' ')}`
      : content;

    const contentSuccess = await sendCmd<{ result: { value: boolean } }>('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = [
            'textarea[placeholder*="正文"]',
            'textarea[placeholder*="内容"]',
            '.content-textarea',
            '.RichText-editor'
          ];
          for (const sel of selectors) {
            const area = document.querySelector(sel);
            if (area) {
              area.focus();
              area.value = '';
              area.dispatchEvent(new Event('input', { bubbles: true }));
              area.value = ${JSON.stringify(fullContent)};
              area.dispatchEvent(new Event('input', { bubbles: true }));
              area.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    console.log(contentSuccess.result?.value ? '✓ Content filled' : '✗ Content fill failed');
    await sleep(1500);

    // Images - show instructions
    console.log('\n📸 MANUAL STEP: Upload images');
    console.log('Please upload these images in order:');
    for (const img of images) {
      console.log(`  - ${img}`);
    }
    console.log('\nWaiting 60 seconds for you to upload images...');
    await sleep(60000);

    // Try to find and click publish button
    console.log('\nLooking for publish button...');
    const publishClicked = await sendCmd<{ result: { value: boolean } }>('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = [
            '.publish-btn',
            '.post-btn',
            'button[type="submit"]'
          ];
          for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn && btn.textContent && btn.textContent.includes('发布')) {
              btn.click();
              return true;
            }
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    if (publishClicked.result?.value) {
      console.log('✓ Publish button clicked');
    } else {
      console.log('✗ Publish button not found, please click manually');
    }

    await sleep(5000);
    console.log('\n✓ Post preparation complete!');
    console.log('Browser will stay open for review. Close it when done.');
    await sleep(120000);

  } catch (error) {
    console.error('Error:', error);
    throw error;
  }
}

// CLI
const args = process.argv.slice(2);
let title: string | undefined;
let content: string | undefined;
const images: string[] = [];
const tags: string[] = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--title' && args[i + 1]) title = args[++i];
  else if (arg === '--content' && args[i + 1]) content = args[++i];
  else if (arg === '--image' && args[i + 1]) images.push(args[++i]);
  else if (arg === '--tags' && args[i + 1]) tags.push(...args[++i].split(/[,，]/));
}

if (!title || !content || images.length === 0) {
  console.error('Usage: --title <t> --content <c> --image <path> [--tags <t1,t2>]\n');
  process.exit(1);
}

postToXhs({ title, content, images, tags }).catch(err => {
  console.error(err);
  process.exit(1);
});
