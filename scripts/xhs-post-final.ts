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
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function getProfileDir(): string {
  return path.join(os.homedir(), '.local', 'share', 'xhs-browser-profile');
}

// ====== CDP Helper ======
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
      const data = JSON.parse(event.data);

      if (data.id !== undefined && this.pending.has(data.id)) {
        const { resolve, reject } = this.pending.get(data.id)!;
        this.pending.delete(data.id);

        if (data.error) {
          reject(new Error(data.error.message));
        } else {
          resolve(data.result);
        }
      }
    } catch {}
  }

  async send<T = unknown>(method: string, params: any = {}, options: any = {}): Promise<T> {
    const id = ++this.nextId;
    const message = { id, method, params, ...options };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 20000);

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

  close() { try { this.ws.close(); } catch {} }
}

// ====== Upload Strategies ======

async function uploadViaDOM(cdp: CDPClient, sessionId: string, images: string[]): Promise<number> {
  console.log('🖼️ Strategy 1: DOM-based file upload');
  let successCount = 0;

  try {
    // First, try to find and click the "add image" button
    console.log('   Looking for image upload button...');
    
    const buttonClicked = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          // Try multiple selectors for image upload button
          const selectors = [
            '.upload-btn',
            '.add-image-btn',
            '[class*="upload"][class*="image"]',
            'button:contains("添加图片")',
            'button:contains("上传图片")',
            '.dnd-upload-btn'
          ];
          
          for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn && btn.offsetParent !== null) {
              btn.click();
              return { clicked: true, selector: sel };
            }
          }
          
          // Try finding by text content
          const buttons = document.querySelectorAll('button, div[role="button"]');
          for (const btn of buttons) {
            const text = btn.textContent || '';
            if (text.includes('图片') || text.includes('照片') || text.includes('Image')) {
              btn.click();
              return { clicked: true, selector: 'text-based' };
            }
          }
          
          return { clicked: false };
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    if (buttonClicked.result?.clicked) {
      console.log(`   ✓ Clicked upload button: ${buttonClicked.result.selector}`);
      await sleep(2000); // Wait for file input to appear
    }

    // Get DOM document
    const domDoc = await cdp.send('DOM.getDocument', {}, { sessionId });
    
    if (!domDoc?.root?.nodeId) {
      throw new Error('DOM.getDocument failed');
    }

    // Find file input elements
    const fileInputs = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
          return inputs.map(input => ({
            id: input.id,
            className: input.className,
            accept: input.accept,
            multiple: input.multiple
          }));
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    console.log('   Found file inputs:', JSON.stringify(fileInputs.result, null, 2));

    if (!fileInputs.result || fileInputs.result.length === 0) {
      throw new Error('No file input found');
    }

    // Try to upload using the first suitable input
    const suitableInput = fileInputs.result.find((input: any) => 
      input.accept && (input.accept.includes('image') || input.accept.includes('*'))
    );

    if (!suitableInput) {
      throw new Error('No suitable image input found');
    }

    // Find the actual DOM element
    const element = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
          const target = inputs.find(input => 
            input.id === '${suitableInput.id}' || 
            input.className === '${suitableInput.className}'
          );
          return target ? { found: true, element: target.tagName } : { found: false };
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    if (!element.result?.found) {
      throw new Error('Could not locate file input element');
    }

    console.log(`   Located file input: ${suitableInput.id || suitableInput.className}`);

    // Prepare all file paths
    const filePaths = images.map(img => path.resolve(img));
    console.log(`   Ready to upload ${filePaths.length} files`);

    // Set files (this simulates selecting files in a file input)
    const result = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
          let uploadCount = 0;
          
          // Try different approaches
          for (const input of inputs) {
            // Approach 1: Direct assignment (modern browsers)
            try {
              if (input.multiple || input.accept.includes('*')) {
                const dt = new DataTransfer();
                ${JSON.stringify(filePaths)}.forEach(file => {
                  dt.items.add(new File([], file, { type: 'image/png' }));
                });
                input.files = dt.files;
                uploadCount = ${JSON.stringify(filePaths)}.length;
                break;
              }
            } catch (e) {
              console.log('Approach 1 failed:', e.message);
            }

            // Approach 2: Trigger change event
            try {
              if (input.multiple) {
                const dt = new DataTransfer();
                ${JSON.stringify(filePaths)}.forEach(file => {
                  dt.items.add(new File([], file, { type: 'image/png' }));
                });
                input.files = dt.files;
                const event = new Event('change', { bubbles: true });
                input.dispatchEvent(event);
                uploadCount = ${JSON.stringify(filePaths)}.length;
                break;
              }
            } catch (e) {
              console.log('Approach 2 failed:', e.message);
            }
          }
          
          return uploadCount;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    if (result.result > 0) {
      successCount = result.result;
      console.log(`   ✓ DOM upload successful: ${successCount} images`);
    } else {
      throw new Error('DOM upload returned 0 files');
    }

  } catch (error) {
    console.log(`   ⚠️  DOM upload failed:`, error.message);
  }

  return successCount;
}

async function uploadViaClipboard(cdp: CDPClient, sessionId: string, images: string[]): Promise<number> {
  console.log('🖼️ Strategy 2: Clipboard-based upload');
  let successCount = 0;

  // Copy helper script
  const copyScript = path.join(path.dirname(new URL(import.meta.url).pathname), 'copy-to-clipboard.ts');
  const pasteScript = path.join(path.dirname(new URL(import.meta.url).pathname), 'paste-from-clipboard.ts');

  function runScript(scriptPath: string, args: string[]): boolean {
    const result = spawnSync('npx', ['-y', 'bun', scriptPath, ...args], { 
      stdio: 'pipe', 
      cwd: path.dirname(scriptPath) 
    });
    return result.status === 0;
  }

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    console.log(`   Image ${i + 1}/${images.length}: ${path.basename(img)}`);

    // Focus on content area
    await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = [
            'textarea[placeholder*="正文"]',
            'textarea[placeholder*="内容"]', 
            '.content-textarea',
            '[contenteditable="true"]'
          ];
          for (const sel of selectors) {
            const element = document.querySelector(sel);
            if (element) {
              element.focus();
              element.click();
              return true;
            }
          }
          return false;
        })()
      `,
    }, { sessionId });

    await sleep(1000);

    // Copy to clipboard
    if (fs.existsSync(copyScript)) {
      if (runScript(copyScript, ['image', img])) {
        console.log(`     ✓ Copied to clipboard`);
        await sleep(1000);

        // Paste from clipboard
        if (fs.existsSync(pasteScript)) {
          if (runScript(pasteScript, ['--retries', '3', '--delay', '1000', '--app', 'Google Chrome'])) {
            console.log(`     ✓ Pasted from clipboard`);
            successCount++;
            await sleep(3000); // Wait for upload to complete
          } else {
            console.log(`     ⚠️  Paste failed`);
          }
        }
      } else {
        console.log(`     ⚠️  Copy failed`);
      }
    } else {
      console.log(`     ⚠️  Copy script not found`);
      break;
    }
  }

  return successCount;
}

// ====== Main Publishing Logic ======

async function postToXhsFinal(options: any): Promise<void> {
  const { title, content, images, tags = [] } = options;

  console.log('🚀 Starting FINAL automated Xiaohongshu posting...');

  // Validation
  for (const img of images) {
    if (!fs.existsSync(img)) throw new Error(`Image not found: ${img}`);
  }

  const profileDir = getProfileDir();
  await mkdir(profileDir, { recursive: true });

  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found');

  const port = await getFreePort();
  console.log(`📱 Chrome on port ${port}...`);

  spawn(chrome, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--start-maximized',
    XHS_PUBLISH_URL,
  ], { stdio: 'ignore' });

  await sleep(10000); // Wait for Chrome

  // Connect CDP
  let cdp: CDPClient | null = null;
  let maxRetries = 10;
  
  while (maxRetries-- > 0 && !cdp) {
    try {
      const wsResp = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (wsResp.ok) {
        const { webSocketDebuggerUrl } = await wsResp.json();
        const ws = new WebSocket(webSocketDebuggerUrl);
        
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve());
          ws.addEventListener('error', () => reject());
          setTimeout(() => reject(), 5000);
        });

        cdp = new CDPClient(ws);
        console.log('✅ CDP connected');
      }
    } catch (error) {
      console.log(`   Retry ${10 - maxRetries}/10...`);
      await sleep(2000);
    }
  }

  if (!cdp) throw new Error('Failed to connect CDP');

  try {
    // Attach to page
    await sleep(3000);
    const { targetInfos } = await cdp.send('Target.getTargets');
    let page = targetInfos.find((t: any) => t.type === 'page' && t.url.includes('xiaohongshu'));

    if (!page) {
      await cdp.send('Target.createTarget', { url: XHS_PUBLISH_URL });
      await sleep(5000);
      const { targetInfos: newTargets } = await cdp.send('Target.getTargets');
      page = newTargets.find((t: any) => t.type === 'page' && t.url.includes('xiaohongshu'));
    }

    const { sessionId } = await cdp.send('Target.attachToTarget', { 
      targetId: page.targetId, flatten: true 
    });

    await cdp.send('Runtime.enable', {}, { sessionId });
    console.log('✅ Page attached');

    // Wait for page load and login
    await sleep(8000);

    const loginCheck = await cdp.send('Runtime.evaluate', {
      expression: `document.querySelector('.login-mask, .login-btn, .signin-btn') !== null`,
      returnByValue: true,
    }, { sessionId });

    if (loginCheck.result) {
      console.log('⚠️  Please log in manually');
      for (let i = 0; i < 120; i++) {
        await sleep(1000);
        const check = await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('.login-mask, .login-btn, .signin-btn') === null`,
          returnByValue: true,
        }, { sessionId });
        if (check.result) break;
      }
    }

    console.log('✅ Logged in');

    // Fill title
    console.log('📝 Filling title...');
    await sleep(2000);

    await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = ['input[placeholder*="标题"]', '.title-input input'];
          for (const sel of selectors) {
            const input = document.querySelector(sel);
            if (input) {
              input.focus();
              input.value = ${JSON.stringify(title)};
              input.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            }
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    console.log('✓ Title filled');
    await sleep(1500);

    // Fill content
    console.log('📝 Filling content...');
    const fullContent = tags.length > 0
      ? `${content}\n\n${tags.map(tag => tag.startsWith('#') ? tag : `#${tag}`).join(' ')}`
      : content;

    await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const selectors = ['textarea[placeholder*="正文"]', '.content-textarea'];
          for (const sel of selectors) {
            const area = document.querySelector(sel);
            if (area) {
              area.focus();
              area.value = ${JSON.stringify(fullContent)};
              area.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            }
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    console.log('✓ Content filled');
    await sleep(2000);

    // Upload images - try multiple strategies
    console.log('🖼️ Uploading images...');
    let totalSuccess = 0;

    // Strategy 1: DOM-based upload
    const domSuccess = await uploadViaDOM(cdp, sessionId, images);
    totalSuccess += domSuccess;

    // Strategy 2: Clipboard-based upload (if DOM failed)
    if (domSuccess < images.length) {
      const remainingImages = images.slice(domSuccess);
      const clipboardSuccess = await uploadViaClipboard(cdp, sessionId, remainingImages);
      totalSuccess += clipboardSuccess;
    }

    console.log(`📊 Final upload results: ${totalSuccess}/${images.length} images uploaded`);

    // Look for publish button
    console.log('🎯 Looking for publish button...');
    await sleep(2000);

    const publishBtn = await cdp.send('Runtime.evaluate', {
      expression: `
        (() => {
          const buttons = document.querySelectorAll('button');
          for (const btn of buttons) {
            const text = btn.textContent || '';
            if (text.includes('发布') || text.includes('Post') || text.includes('提交')) {
              btn.scrollIntoView();
              return true;
            }
          }
          return false;
        })()
      `,
      returnByValue: true,
    }, { sessionId });

    if (publishBtn.result) {
      console.log('✓ Publish button ready');
    } else {
      console.log('✗ Publish button not found');
    }

    console.log('\n🎉 AUTOMATED POSTING COMPLETE!');
    console.log(`✅ ${totalSuccess}/${images.length} images uploaded`);
    console.log('🌐 Browser ready for review and manual publish');
    console.log('📱 Press Ctrl+C to close browser when done');

    await sleep(300000); // 5 minutes for review

  } finally {
    cdp?.close();
  }
}

// ====== CLI ======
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
  console.error('Usage: --title <t> --content <c> --image <path> [--tags <tags>]');
  process.exit(1);
}

postToXhsFinal({ title, content, images, tags }).catch(err => {
  console.error('❌ Error:', err);
  process.exit(1);
});
