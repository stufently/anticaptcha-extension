// Puppeteer: enableExtensions снимает флаг --disable-extensions, который он добавляет сам.
import puppeteer from 'puppeteer-core';
import { ALLOW_HTTP, FIXTURE_HOST, RECORD_EVENTS, runExample } from '../lib/harness.mjs';

await runExample('puppeteer/chromium', async ({ extensionDir, profileDir, port, pageUrl, onClose }) => {
  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, // Chromium, не брендовый Chrome
    headless: true,
    userDataDir: profileDir,
    enableExtensions: true,
    args: [
      '--no-sandbox', // только для контейнера без user namespaces
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      `--host-resolver-rules=MAP ${FIXTURE_HOST} 127.0.0.1:${port}`,
      ALLOW_HTTP,
    ],
  });
  onClose(() => browser.close());
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(RECORD_EVENTS);
  await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
  return { evaluate: expression => page.evaluate(expression), browser: await browser.version() };
}, { packages: { 'puppeteer-core': import.meta.resolve('puppeteer-core') } });
