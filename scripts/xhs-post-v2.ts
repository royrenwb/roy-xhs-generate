import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const XHS_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish';

// ====== Utility Functions ======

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
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function getProfileDir(): string {
  return path.join(os.homedir(), '.local', 'share', 'xhs-browser-profile');
}

// ====== Clipboard Functions ======

const scriptDir = path.dirname(new URL(import.meta.url).pathname);

function runBunScript(scriptPath: string, args: string[]): boolean {
  const result = spawnSync('npx', ['-y', 'bun', scriptPath, ...args], { stdio: 'ignore' });
  return result.status === 0;
}

async function copyImageToClipboard(imagePath: string): Promise<boolean> {
  const copyScript = path.join(scriptDir, 'copy-to-clipboard.ts');
  
  // Try Baoyu script first
  if (fs.existsSync(copyScript)) {
    const result = runBunScript(copyScript, ['image', imagePath]);
    if (result) {
      console.log('   ✓ Copied via Baoyu script');
      return true;
    }
  }

  // Fallback: osascript for macOS
  if (process.platform === 'darwin') {
    const result = spawnSync('osascript', ['-e', 
      `tell application "System Events" to set the clipboard to ( POSIX file "${imagePath}" as image )`]);
    if (result.status === 0) {
      console.log('   ✓ Copied via osascript');
      return true;
    }
  }

  console.log('   ✗ Failed to copy to clipboard');
  return false;
}

async function pasteFromClipboard(appName = 'Google Chrome', retries = 3, delayMs = 500): Promise<boolean> {
  const pasteScript = path.join(scriptDir, 'paste-from-clipboard.ts');

  if (fs.existsSync(pasteScript)) {
    const result = runBunScript(pasteScript, ['--retries', String(retries), '--delay', String(delayMs), '--app', appName]);
    if (result) {
      console.log('   ✓ Pasted via Baoyu script');
      return true;
    }
  }

  // Fallback: osascript
  if (process.platform === 'darwin') {
    spawnSync('osascript', ['-e', `tell application "${appName}" to activate`]);
    await sleep(200);
    
    // Simulate Command+V
    const result = spawnSync('osascript', ['-e', `
      tell application "System Events"
        keystroke "v" using command down
      end tell
    `]);
    return result.status === 0;
  }

  console.log('   ✗ Failed to paste');
  return false;
}

// ====== CDP Helper ======

interface CdpRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface CdpResponse {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
}

class CDPClient {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', this.handleMessage.bind(this));
  }

  private handleMessage(event: MessageEvent): void {
    try {
      const data = JSON.parse(event.data) as CdpResponse;

      if (data.id !== undefined && this.pending.has(data.id)) {
        const { resolve, reject } = this.pending.get(data.id)!;
        this.pending.delete(data.id);

        if (data.error?.message) {
          reject(new Error(data.error.message));
        } else {
          resolve(data.result);
        }
      }
    } catch {}
  }

  async send<T = unknown>(method: string, params?: Record<string, unknown>, options?: { sessionId?: string }): Promise<T> {
    const id = ++this.nextId;
    const message: CdpRequest = { id, method, params };
    if (options?.sessionId) message.sessionId = options.sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });

      this.ws.send(JSON.stringify(message));
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

// ====== Main Posting Logic ======

export interface XhsPostOptions {
  title: string;
  content: string;
  images: string[];
  tags?: string[];
  timeoutMs?: number;
  profileDir?: string;
}

export async function postToXhs(options: XhsPostOptions): Promise<void> {
  const { title, content, images = [], tags = [], timeoutMs = 300000 } = options;

  // Validate images
  for (const img of images) {
    if (!fs.existsSync(img)) {
      throw new Error(`Image not found: ${img}`);
    }
  }

  const profileDir = options.profileDir || getProfileDir();
  await mkdir(profileDir, { recursive: true });

  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found');

  const port = await getFreePort();
  console.log(`🚀 Launching Chrome (port ${port}, profile: ${profileDir})`);

  spawn(chrome, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--start-maximized',
    XHS_PUBLISH_URL,
  ], { stdio: 'ignore' });

  // Wait for Chrome to start
  console.log('⏳ Waiting for Chrome...');
  await sleep(8000);

  // Connect CDP
  let maxRetries = 10;
  let cdp: CDPClient | null = null;

  while (maxRetries-- > 0) {
    try {
      const wsResp = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (!wsResp.ok) throw new Error('CDP endpoint not ready');

      const { webSocketDebuggerUrl } = await wsResp.json() as { webSocketDebuggerUrl: string };
      const ws = new WebSocket(webSocketDebuggerUrl);

      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', () => reject(new Error('WebSocket connect failed')));
        setTimeout(() => reject(new Error('WebSocket timeout')), 5000);
      });

      cdp = new CDPClient(ws);
      console.log('✅ Connected to Chrome CDP');
      break;
    } catch (error) {
      console.log(`   Retrying... (${10 - maxRetries}/10)`);
      await sleep(2000);
    }
  }

  if (!cdp) {
    throw new Error('Failed to connect to Chrome');
  }

  try {
    // Attach to page
    console.log('📄 Attaching to page...');
    await sleep(3000);

    const { targetInfos } = await cdp.send('Target.getTargets');
    let page = targetInfos.find((t: any) => t.type === 'page' && t.url.includes('xiaohongshu'));

    if (!page) {
      console.log('   Page not found, creating...');
      await cdp.send('Target.createTarget', { url: XHS_PUBLISH_URL });
      await sleep(5000);

      const { targetInfos: newTargets } = await cdp.send('Target.getTargets');
      page = newTargets.find((t: any) => t.type === 'page' && t.url.includes('xiaohongshu'));
    }

    const { sessionId } = await cdp.send('Target.attachToTarget', { 
      targetId: page.targetId, 
      flatten: true 
    });

    await cdp.send('Runtime.enable', {}, { sessionId });
    await cdp.send('Page.enable', {}, { sessionId });
    console.log('✅ Attached to page');

    // Wait for page load and check login
    await sleep(6000);
    console.log('🔐 Checking login status...');

    const loginCheck = await cdp.send('Runtime.evaluate', {
      expression: `document.querySelector('.login-mask, .login-btn, .signin-btn') !== null`,
      returnByValue: true,
    }, { sessionId });

    if (loginCheck.result) {
      console.log('⚠️  Not logged in. Please log in manually.');
      console.log('🕑 Waiting for you to log in (press Ctrl+C to cancel)...');

      // Keep checking until logged in
      let loggedIn = false;
      for (let i = 0; i < 120; i++) { // Wait up to 2 minutes
        await sleep(1000);
        const check = await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('.login-mask, .login-btn, .signin-btn') === null`,
          returnByValue: true,
        }, { sessionId });
        if (check.result) {
          loggedIn = true;
          break;
        }
      }

      if (!loggedIn) {
        throw new Error('Login timeout');
      }
    }

    console.log('✅ Logged in');

    // Fill title
    console.log('📝 Filling title...');
    await sleep(2000);

    const titleSuccess = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = [
            'input[placeholder*="标题"]',
            'input[placeholder*="Title"]',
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
              console.log('Title filled successfully');
              return true;
            }
          }
          console.log('Title input not found');
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    console.log(titleSuccess.result ? '✓ Title filled' : '✗ Title fill failed');
    await sleep(2000);

    // Fill content
    console.log('📝 Filling content...');
    const fullContent = tags.length > 0
      ? `${content}\n\n${tags.map(tag => tag.startsWith('#') ? tag : `#${tag}`).join(' ')}`
      : content;

    const contentSuccess = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = [
            'textarea[placeholder*="正文"]',
            'textarea[placeholder*="内容"]',
            'textarea[placeholder*="Content"]',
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
              console.log('Content filled successfully');
              return true;
            }
          }
          console.log('Content area not found');
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    console.log(contentSuccess.result ? '✓ Content filled' : '✗ Content fill failed');
    await sleep(3000);

    // Upload images using clipboard method
    console.log('🖼️ Uploading images...');
    
    // First, find and click on image upload area
    const uploadAreaClicked = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = [
            '.upload-btn',
            '.add-image-btn',
            'input[type="file"]',
            '[class*="upload"]'
          ];
          for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn && btn.offsetParent !== null) {
              btn.click();
              console.log('Upload area clicked');
              return true;
            }
          }
          // Try content area instead
          const contentArea = document.querySelector('textarea[placeholder*="正文"], .content-textarea');
          if (contentArea) {
            contentArea.click();
            contentArea.focus();
            console.log('Content area clicked for paste');
            return true;
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    if (uploadAreaClicked.result) {
      await sleep(1000);
    }

    let uploadSuccessCount = 0;
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      console.log(`   Image ${i + 1}/${images.length}: ${path.basename(img)}`);

      // Click on editor for focusing
      await cdp.send('Runtime.evaluate', {
        expression: `document.querySelector('textarea[placeholder*="正文"], .content-textarea')?.focus()`,
      }, { sessionId });

      await sleep(1000);

      console.log(`   Image copied, attempting to paste...`);
      console.log(`   Focus completed, activating Chrome...`);

      // Copy image to clipboard
      const copied = await copyImageToClipboard(img);
      console.log(`   Copy result: ${copied ? 'success' : 'failed'}`);
      
      if (copied) {
        await sleep(1000);
        console.log(`   Attempting paste operation...`);

        // Paste image
        const pasted = await pasteFromClipboard('Google Chrome');
        console.log(`   Paste result: ${pasted ? 'success' : 'failed'}`);

        if (pasted) {
          console.log(`   ✓ Image ${i + 1} uploaded`);
          uploadSuccessCount++;
        } else {
          console.log(`   ⚠️  Failed to paste image ${i + 1}`);
        }
      } else {
        console.log(`   ⚠️  Failed to copy image ${i + 1}`);
      }

      await sleep(3000); // Wait for image to upload
    }

    console.log(`📊 Upload summary: ${uploadSuccessCount}/${images.length} images uploaded`);

    // Try to find publish button
    console.log('🎯 Looking for publish button...');
    await sleep(2000);

    const publishFound = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const buttons = document.querySelectorAll('button');
          for (const btn of buttons) {
            const text = btn.textContent || '';
            if (text.includes('发布') || text.includes('Post') || text.includes('提交')) {
              btn.scrollIntoView();
              console.log('Publish button found');
              return true;
            }
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    if (publishFound.result) {
      console.log('✓ Publish button available');
    } else {
      console.log('✗ Publish button not found');
    }

    console.log('\n✅ Preparation complete!');
    console.log('🌐 Browser will stay open for final review and publish.');
    console.log('📝 Please review the content and:');
    console.log('1. Upload any missing images if needed');
    console.log('2. Click the "发布" (Publish) button');
    console.log(`⏰ Browser will close automatically in ${(timeoutMs / 60000).toFixed(0)} minutes`);
    
    await sleep(timeoutMs);
    console.log('🎉 Session complete!');

  } finally {
    cdp?.close();
  }
}

// ====== CLI ======

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let title: string | undefined;
  let content: string | undefined;
  const images: string[] = [];
  const tags: string[] = [];
  let timeout = 300000; // 5 minutes

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--title' && args[i + 1]) title = args[++i];
    else if (arg === '--content' && args[i + 1]) content = args[++i];
    else if (arg === '--image' && args[i + 1]) images.push(args[++i]);
    else if (arg === '--tags' && args[i + 1]) tags.push(...args[++i].split(/[,，]/));
    else if (arg === '--timeout' && args[i + 1]) timeout = parseInt(args[++i]);
  }

  if (!title || !content || images.length === 0) {
    console.error('Usage: --title <t> --content <c> --image <path> [--tags <tags>] [--timeout <ms>]');
    console.error('');
    console.error('Example:');
    console.error('  bun xhs-post-v2.ts \\');
    console.error('    --title "My Title" \\');
    console.error('    --content "My content" \\');
    console.error('    --image ./img1.png --image ./img2.png \\');
    console.error('    --tags AI,Tool,Review \\');
    console.error('    --timeout 120000');
    process.exit(1);
  }

  await postToXhs({ title, content, images, tags, timeoutMs: timeout });
}

main().catch(err => {
  console.error('❌ Error:', err);
  process.exit(1);
});
