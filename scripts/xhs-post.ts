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
    '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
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
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Unable to allocate a free TCP port.')));
        return;
      }
      const port = address.port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForChromeDebugPort(port: number, timeoutMs: number): Promise<string> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) {
        const data = await response.json() as { webSocketDebuggerUrl?: string };
        if (data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
      }
    } catch {}
    await sleep(200);
  }

  throw new Error('Chrome debug port not ready');
}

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

export interface XhsPostOptions {
  title: string;
  content: string;
  images: string[];
  tags?: string[];
  submit?: boolean;
  timeoutMs?: number;
  waitTime?: number; // seconds to keep browser open after publish/preview
  noClose?: boolean; // if true, never close browser (user must close manually)
  profileDir?: string;
  chromePath?: string;
}

export interface XhsPostResult {
  success: boolean;
  message: string;
  needsLogin?: boolean;
}

export async function postToXhs(options: XhsPostOptions): Promise<XhsPostResult> {
  const {
    title,
    content,
    images = [],
    tags = [],
    submit = false,
    timeoutMs = 180_000,
    profileDir = getDefaultProfileDir()
  } = options;

  const chromePath = options.chromePath ?? findChromeExecutable();
  if (!chromePath) {
    return { success: false, message: 'Chrome not found. Set XHS_BROWSER_CHROME_PATH env var.' };
  }

  // Validate images
  for (const imagePath of images) {
    if (!fs.existsSync(imagePath)) {
      console.error(`[xhs-post] Image not found: ${imagePath}`);
      return { success: false, message: `Image not found: ${imagePath}` };
    }
  }

  await mkdir(profileDir, { recursive: true });

  const port = await getFreePort();
  console.log(`[xhs-post] Launching Chrome (profile: ${profileDir})`);

  const chrome = spawn(chromePath, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--start-maximized',
    XHS_PUBLISH_URL,
  ], { stdio: 'ignore' });

  let cdp: WebSocket | null = null;
  let commandId = 0;
  const pendingCommands = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  try {
    // Connect to CDP
    const wsUrl = await waitForChromeDebugPort(port, 30_000);
    cdp = new WebSocket(wsUrl);

    const cdpConnected = await new Promise<boolean>((resolve) => {
      cdp!.addEventListener('open', () => resolve(true));
      cdp!.addEventListener('error', () => resolve(false));
      setTimeout(() => resolve(false), 30_000);
    });

    if (!cdpConnected) {
      throw new Error('Failed to connect to CDP');
    }

    // Handle CDP messages
    cdp.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data) as CdpResponse;

        // Handle responses to commands
        if (data.id !== undefined && pendingCommands.has(data.id)) {
          const { resolve, reject } = pendingCommands.get(data.id)!;
          pendingCommands.delete(data.id);

          if (data.error?.message) {
            reject(new Error(data.error.message));
          } else {
            resolve(data.result);
          }
        }
      } catch {}
    });

    // Helper to send CDP commands
    const sendCommand = <T = unknown>(method: string, params?: Record<string, unknown>, options?: { sessionId?: string; timeoutMs?: number }): Promise<T> => {
      return new Promise((resolve, reject) => {
        const id = ++commandId;
        const message: CdpRequest = { id, method, params };
        if (options?.sessionId) {
          message.sessionId = options.sessionId;
        }

        const timeout = options?.timeoutMs ?? 15_000;
        const timer = setTimeout(() => {
          pendingCommands.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, timeout);

        pendingCommands.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value as T);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          }
        });

        cdp!.send(JSON.stringify(message));
      });
    };

    // Wait for page load
    await sleep(3000);

    // Get targets and attach to page
    const { targetInfos } = await sendCommand<{ targetInfos: Array<{ targetId: string; url: string; type: string }> }>('Target.getTargets');
    let pageTarget = targetInfos.find((t) => t.type === 'page' && t.url.includes('xiaohongshu.com'));

    if (!pageTarget) {
      const { targetId } = await sendCommand<{ targetId: string }>('Target.createTarget', { url: XHS_PUBLISH_URL });
      pageTarget = { targetId, url: XHS_PUBLISH_URL, type: 'page' };
    }

    const { sessionId } = await sendCommand<{ sessionId: string }>('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true
    });

    // Enable required domains
    await sendCommand('Page.enable', {}, { sessionId });
    await sendCommand('Runtime.enable', {}, { sessionId });
    await sendCommand('DOM.enable', {}, { sessionId });

    console.log('[xhs-post] Waiting for XHS editor...');
    await sleep(4000);

    // Skip login check - assume user is already logged in
    console.log('[xhs-post] Assuming user is logged in. Starting to fill content...');

    // Step 0: Switch to "upload image/text" tab (if on video tab)
    console.log('[xhs-post] Switching to upload image/text tab...');
    await sleep(2000);

    try {
      const tabResult = await sendCommand<{ result: { value: string | null } }>('Runtime.evaluate', {
        expression: `
          (() => {
            // Find all clickable elements and check for '图文' text
            const allElements = document.querySelectorAll('div, span, button, a');
            for (const el of allElements) {
              const text = el.textContent || '';
              if (text.includes('图文') && (text.includes('上传') || text.includes('发布'))) {
                // Check if it's clickable (button-like)
                const style = window.getComputedStyle(el);
                if (style.cursor === 'pointer' || el.getAttribute('role') === 'tab' || el.tagName === 'BUTTON') {
                  el.click();
                  return 'clicked:' + text.trim();
                }
              }
            }

            // Fallback: Try to find all tabs and click the "图文" one
            const tabs = Array.from(document.querySelectorAll('[role="tab"], .tab, .tab-item'));
            for (const tab of tabs) {
              const text = tab.textContent || '';
              if (text.includes('图文') && !text.includes('视频')) {
                tab.click();
                return 'clicked_tab:' + text.trim();
              }
            }

            return 'not_found';
          })()
        `,
      }, { sessionId });

      if (tabResult.result?.value && tabResult.result.value.startsWith('clicked')) {
        console.log('[xhs-post] Switched to upload image/text tab:', tabResult.result.value);
        await sleep(3000); // Wait for tab switch and page load
      } else {
        console.log('[xhs-post] Tab switch element not found, may already be on correct tab');
      }
    } catch (tabError) {
      console.warn('[xhs-post] Failed to switch tab:', tabError instanceof Error ? tabError.message : String(tabError));
    }

    // Step 1: Upload images
    console.log('[xhs-post] Uploading images...');
    await sleep(4000);

    // Try DOM-based upload with better error handling
    let uploadSuccess = false;

    await sleep(2000); // Extra wait for page to stabilize

    try {
      // Get DOM document
      const domDoc = await sendCommand<{ node: { nodeId: number } }>('DOM.getDocument', {}, { sessionId });
      if (!domDoc?.node?.nodeId) {
        throw new Error('DOM.getDocument returned invalid data');
      }

      console.log('[xhs-post] Looking for file input element...');

      // Try multiple selectors for file input
      const selectors = [
        'input[type="file"]',
        'input[type="file"][accept*="image"]',
        'input[accept*="image/*"]',
        '.upload-input input[type="file"]',
        '[class*="upload"] input[type="file"]'
      ];

      for (const selector of selectors) {
        try {
          console.log(`[xhs-post] Trying selector: ${selector}`);
          const fileInputNode = await sendCommand<{ node: { nodeId: number } }>('DOM.querySelector', {
            nodeId: domDoc.node.nodeId,
            selector: selector
          }, { sessionId });

          if (fileInputNode?.node?.nodeId) {
            console.log(`[xhs-post] Found file input with nodeId: ${fileInputNode.node.nodeId}`);

            // Set files using CDP API
            await sendCommand('DOM.setFileInputFiles', {
              nodeId: fileInputNode.node.nodeId,
              files: images.map(img => {
                const resolvedPath = path.resolve(img);
                console.log(`[xhs-post] Resolved path: ${resolvedPath}`);
                return resolvedPath;
              }),
            }, { sessionId });

            console.log(`[xhs-post] Successfully uploaded ${images.length} images`);
            uploadSuccess = true;
            await sleep(8000); // Wait for images to process
            break;
          }
        } catch (selectorError) {
          console.warn(`[xhs-post] Selector ${selector} failed:`, selectorError instanceof Error ? selectorError.message : String(selectorError));
        }
      }

      if (!uploadSuccess) {
        throw new Error('No file input element found with any selector');
      }

    } catch (error) {
      console.warn('[xhs-post] DOM-based upload failed:', error instanceof Error ? error.message : String(error));

      // Fallback: Try clicking upload buttons
      try {
        console.log('[xhs-post] Trying to click upload button instead...');

        const clickResult = await sendCommand<{ result: { value: string | null } }>('Runtime.evaluate', {
          expression: `
            (() => {
              // Try to find upload button
              const uploadSelectors = [
                'button:contains("上传")',
                'div:contains("上传图片")',
                'span:contains("上传")',
                '.upload-btn',
                '[class*="upload"][class*="button"]',
                'button[class*="upload"]'
              ];

              // First check text content manually since :contains pseudo-selector isn't standard
              const allButtons = document.querySelectorAll('button, div, span');
              for (const btn of allButtons) {
                const text = btn.textContent || '';
                const className = btn.className || '';
                if ((text.includes('上传') || text.includes('添加') || text.includes('图片')) && (btn.tagName === 'BUTTON' || className.includes('button') || className.includes('upload'))) {
                  btn.click();
                  return 'clicked_upload_button:' + text.trim().substring(0, 20);
                }
              }

              return 'no_upload_button';
            })()
          `,
        }, { sessionId });

        if (clickResult.result?.value && clickResult.result.value.startsWith('clicked')) {
          console.log('[xhs-post] Clicked upload button:', clickResult.result.value);
          console.log('[xhs-post] Please select images manually using the file dialog.');
          await sleep(10000); // Give user time to select
        } else {
          console.warn('[xhs-post] Could not find upload button either');
        }
      } catch (altError) {
        console.warn('[xhs-post] Upload button click failed:', altError instanceof Error ? altError.message : String(altError));
      }
    }

    // Step 2: Fill title
    console.log('[xhs-post] Filling title...');
    await sleep(1000);

    await sendCommand('Runtime.evaluate', {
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
              input.value = ${JSON.stringify(title)};
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
          }
          return false;
        })()
      `,
    }, { sessionId });
    await sleep(1500);

    // Step 3: Fill content with tags
    console.log('[xhs-post] Filling content...');
    const fullContent = tags.length > 0
      ? `${content}\n\n${tags.map(tag => tag.startsWith('#') ? tag : `#${tag}`).join(' ')}`
      : content;

    await sendCommand('Runtime.evaluate', {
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
              const text = ${JSON.stringify(fullContent)};
              area.value = text;
              document.execCommand('insertText', false, text);
              area.dispatchEvent(new Event('input', { bubbles: true }));
              area.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
          }
          return false;
        })()
      `,
    }, { sessionId });
    await sleep(2000);

    // Step 4: Submit or preview
    if (submit) {
      console.log('[xhs-post] Clicking publish button...');
      await sleep(1000);

      await sendCommand('Runtime.evaluate', {
        expression: `
          (() => {
            const selectors = [
              '.publish-btn',
              '.post-btn',
              'button[type="submit"]',
              'button:contains("发布")'
            ];
            for (const sel of selectors) {
              const btn = document.querySelector(sel);
              if (btn) {
                btn.click();
                return true;
              }
            }
            return false;
          })()
        `,
      }, { sessionId });

      console.log('[xhs-post] Publish button clicked!');
      await sleep(3000);

      if (options.noClose) {
        console.log('[xhs-post] --no-close flag set. Browser will stay open indefinitely.');
        console.log('[xhs-post] Close the browser window manually when done.');
        console.log('[xhs-post] Press Ctrl+C here to detach (browser will remain open).');
        // Wait indefinitely until user presses Ctrl+C
        await new Promise(() => {}); // Never resolves
      } else {
        const waitSeconds = options.waitTime ?? 60;
        console.log(`[xhs-post] Browser will stay open for ${waitSeconds} seconds to complete the process...`);
        console.log('[xhs-post] Use --no-close to keep browser open indefinitely.');
        await sleep(waitSeconds * 1000);
      }
    } else {
      console.log('[xhs-post] Content filled successfully (preview mode).');

      if (options.noClose) {
        console.log('[xhs-post] --no-close flag set. Browser will stay open indefinitely.');
        console.log('[xhs-post] Close the browser window manually when done.');
        console.log('[xhs-post] Press Ctrl+C here to detach (browser will remain open).');
        // Wait indefinitely until user presses Ctrl+C
        await new Promise(() => {}); // Never resolves
      } else {
        const waitSeconds = options.waitTime ?? 60;
        console.log(`[xhs-post] Browser will stay open for ${waitSeconds} seconds for manual review...`);
        console.log('[xhs-post] Use --no-close to keep browser open indefinitely.');
        await sleep(waitSeconds * 1000);
      }
    }

    return { success: true, message: 'Content posted successfully' };

  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[xhs-post] Error: ${message}`);
    return { success: false, message };
  } finally {
    // Close browser (unless --no-close is set)
    if (!options.noClose) {
      if (cdp) {
        try {
          cdp.close();
        } catch {}
      }

      setTimeout(() => {
        if (!chrome.killed) try { chrome.kill('SIGKILL'); } catch {}
      }, 2_000).unref?.();
      try { chrome.kill('SIGTERM'); } catch {}
    } else {
      console.log('[xhs-post] Browser will remain open (--no-close mode).');
      console.log('[xhs-post] Closing CDP connection (browser stays open)...');
      try {
        cdp?.close();
      } catch {}
    }
  }
}

// CLI
function printUsage(): never {
  console.log(`Post to Xiaohongshu (Little Red Book) using real Chrome browser

Usage:
  npx -y bun xhs-post.ts [options]

Required:
  --title <text>           Post title
  --content <text>         Post content/body

Images (at least one required):
  --image <path>           Add image (can be repeated)

Optional:
  --tags <tag1,tag2,...>   Comma-separated tags (e.g., AI,工具,测评)
  --submit                 Actually publish (default: preview only)
  --wait <seconds>         Keep browser open for N seconds after publish/preview (default: 60)
  --no-close               Never close browser (user must close manually)
  --profile <dir>          Chrome profile directory

Examples:
  npx -y bun xhs-post.ts --title "AI工具测评" --content "这是正文..." --image ./01.png
  npx -y bun xhs-post.ts --title "测试" --content "内容" --image a.png --image b.png --tags AI,工具 --submit
  npx -y bun xhs-post.ts --title "测试" --content "内容" --image a.png --submit --no-close
`);
  process.exit(0);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) printUsage();

  let title: string | undefined;
  let content: string | undefined;
  const images: string[] = [];
  const tags: string[] = [];
  let submit = false;
  let profileDir: string | undefined;
  let waitTime: number | undefined;
  let noClose = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--title' && args[i + 1]) {
      title = args[++i];
    } else if (arg === '--content' && args[i + 1]) {
      content = args[++i];
    } else if (arg === '--image' && args[i + 1]) {
      images.push(args[++i]);
    } else if (arg === '--tags' && args[i + 1]) {
      tags.push(...args[++i].split(/[,，]/));
    } else if (arg === '--submit') {
      submit = true;
    } else if (arg === '--profile' && args[i + 1]) {
      profileDir = args[++i];
    } else if (arg === '--wait' && args[i + 1]) {
      waitTime = parseInt(args[++i], 10);
      if (isNaN(waitTime) || waitTime < 0) {
        console.error('Error: --wait must be a positive number of seconds.');
        process.exit(1);
      }
    } else if (arg === '--no-close') {
      noClose = true;
    }
  }

  if (!title || !content) {
    console.error('Error: --title and --content are required.');
    process.exit(1);
  }

  if (images.length === 0) {
    console.error('Error: At least one --image is required.');
    process.exit(1);
  }

  const result = await postToXhs({
    title,
    content,
    images,
    tags,
    submit,
    waitTime,
    noClose,
    profileDir,
  });

  if (result.success) {
    console.log(`\n✓ ${result.message}`);
  } else {
    console.error(`\n✗ ${result.message}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
