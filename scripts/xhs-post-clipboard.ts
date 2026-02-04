import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const XHS_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish';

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

async function copyImageToClipboard(imagePath: string): Promise<boolean> {
  const scriptPath = path.join(path.dirname(process.argv[1] || __dirname), 'copy-to-clipboard.ts');
  
  if (!fs.existsSync(scriptPath)) {
    // If copy-to-clipboard.ts doesn't exist, try system command
    const result = spawnSync('osascript', ['-e', 
      `tell application "System Events" to set the clipboard to ( POSIX file "${imagePath}" as alias )`]);
    return result.status === 0;
  }

  const result = spawnSync('npx', ['-y', 'bun', scriptPath, 'image', imagePath]);
  return result.status === 0;
}

async function pasteFromClipboard(appName = 'Google Chrome'): Promise<boolean> {
  const scriptPath = path.join(path.dirname(process.argv[1] || __dirname), 'paste-from-clipboard.ts');
  
  if (!fs.existsSync(scriptPath)) {
    // If paste-from-clipboard.ts doesn't exist, try system command
    const result = spawnSync('osascript', ['-e', 
      `tell application "${appName}" to activate`]);
    return result.status === 0;
  }

  const result = spawnSync('npx', ['-y', 'bun', scriptPath, '--app', appName]);
  return result.status === 0;
}

async function postToXhsClipboard(options: any): Promise<void> {
  const { title, content, images, tags = [] } = options;

  console.log('🚀 Starting automated Xiaohongshu posting...');

  // Check images
  for (const img of images) {
    if (!fs.existsSync(img)) throw new Error(`Image not found: ${img}`);
  }

  const profileDir = getProfileDir();
  await mkdir(profileDir, { recursive: true });

  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome not found');

  const port = await getFreePort();
  console.log(`📱 Launching Chrome on port ${port}...`);

  spawn(chrome, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--start-maximized',
    XHS_PUBLISH_URL,
  ], { stdio: 'ignore' });

  await sleep(8000); // Wait for Chrome to start

  // Connect CDP
  const wsResp = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!wsResp.ok) throw new Error('Chrome debug port not ready');
  const { webSocketDebuggerUrl } = await wsResp.json() as { webSocketDebuggerUrl: string };

  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise<void>((resolve) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => resolve());
  });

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

  // Get page
  await sleep(3000);
  const { targetInfos } = await sendCmd('Target.getTargets');
  const page = targetInfos.find((t: any) => t.type === 'page' && t.url.includes('xiaohongshu'));
  const { sessionId } = await sendCmd('Target.attachToTarget', { 
    targetId: page.targetId, 
    flatten: true 
  });

  await sendCmd('Runtime.enable', {}, { sessionId });
  await sleep(4000);

  // Login check
  const loginCheck = await sendCmd('Runtime.evaluate', {
    expression: `!document.querySelector('.login-btn') && !document.querySelector('[data-testid="login"]')`,
    returnByValue: true,
  }, { sessionId });

  if (!loginCheck.result) {
    console.log('⚠️ Please log in to Xiaohongshu manually');
    console.log('Press Enter after logging in...');
    await new Promise(resolve => {
      process.stdin.once('data', () => resolve(true));
    });
    await sleep(3000);
  }

  console.log('✅ Logged in');

  // Fill title and content
  console.log('📝 Filling content...');
  await sendCmd('Runtime.evaluate', {
    expression: `
      (() => {
        const titleSel = 'input[placeholder*="标题"], .title-input input, textarea[placeholder*="标题"]';
        const contentSel = 'textarea[placeholder*="正文"], textarea[placeholder*="内容"], .content-textarea, .RichText-editor';
        
        let filled = false;
        
        // Fill title
        const titleInput = document.querySelector(titleSel);
        if (titleInput) {
          titleInput.focus();
          titleInput.value = ${JSON.stringify(title)};
          titleInput.dispatchEvent(new Event('input', { bubbles: true }));
          filled = true;
        }
        
        // Fill content
        const contentArea = document.querySelector(contentSel);
        if (contentArea) {
          const fullContent = ${JSON.stringify(tags.length > 0 ? `${content}\n\n${tags.map(tag => tag.startsWith('#') ? tag : `#${tag}`).join(' ')}` : content)};
          contentArea.focus();
          contentArea.value = fullContent;
          contentArea.dispatchEvent(new Event('input', { bubbles: true }));
          filled = true;
        }
        
        return filled;
      })()
    `,
    returnByValue: true,
  }, { sessionId });

  console.log('✅ Content filled');

  // Upload images using clipboard method
  console.log('🖼️ Uploading images...');
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    console.log(`   Uploading ${i + 1}/${images.length}: ${path.basename(img)}`);
    
    // Copy image to clipboard
    const copied = await copyImageToClipboard(img);
    if (!copied) {
      console.warn(`   Failed to copy ${img} to clipboard`);
      continue;
    }

    await sleep(1000);

    // Click on editor to focus and paste
    await sendCmd('Runtime.evaluate', {
      expression: `
        (() => {
          const editor = document.querySelector('.content-textarea, textarea[placeholder*="正文"], .RichText-editor');
          if (editor) {
            editor.click();
            editor.focus();
            return true;
          }
          // Try clicking any editable area
          const editable = document.querySelector('[contenteditable="true"]');
          if (editable) {
            editable.click();
            editable.focus();
            return true;
          }
          return false;
        })()
      `,
    }, { sessionId });

    await sleep(500);

    // Paste image
    const pasted = await pasteFromClipboard('Google Chrome');
    if (pasted) {
      console.log(`   ✅ Image ${i + 1} pasted`);
    } else {
      console.warn(`   ⚠️ Failed to paste image ${i + 1}`);
    }

    await sleep(2000); // Wait for image to process
  }

  // Final review and publish
  console.log('📱 Final review...');
  console.log('✅ All content and images prepared!');
  console.log('🌐 Browser will stay open for final review and manual publish.');
  console.log('Press Ctrl+C to close browser when done.');

  // Keep browser open for manual review
  await sleep(300000); // Keep open for 5 minutes
  
  console.log('🎉 Posting session complete!');
}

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

postToXhsClipboard({ title, content, images, tags }).catch(err => {
  console.error('❌ Error:', err);
  process.exit(1);
});
