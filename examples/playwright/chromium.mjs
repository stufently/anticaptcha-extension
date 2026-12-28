// Playwright + Chromium: расширения работают только в persistent context.
import { chromium } from 'playwright';
import { FIXTURE_HOST, RECORD_EVENTS, runExample } from '../lib/harness.mjs';

await runExample('playwright/chromium', async ({ extensionDir, profileDir, port, pageUrl, onClose }) => {
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium', // полный Chromium: в headless shell расширений нет
    headless: true,
    chromiumSandbox: false, // в контейнере без user namespaces песочница не стартует
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      `--host-resolver-rules=MAP ${FIXTURE_HOST} 127.0.0.1:${port}`,
    ],
  });
  onClose(() => context.close());
  await context.addInitScript(RECORD_EVENTS);
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
  const { product } = await (await context.newCDPSession(page)).send('Browser.getVersion');
  return { evaluate: expression => page.evaluate(expression), browser: product };
}, { packages: { playwright: import.meta.resolve('playwright') } });
