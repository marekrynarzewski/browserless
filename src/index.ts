import express from 'express';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import type { Browser, HTTPResponse, Page } from 'puppeteer';

puppeteer.use(StealthPlugin());

const app = express();
const port = process.env.PORT ? Number(process.env.PORT) : 3000;
const browserProfile = process.env.BROWSER_PROFILE || `/tmp/browserless-profile-${process.pid}`;
const chromeExecutable = process.env.CHROME_EXECUTABLE || '/usr/bin/google-chrome';
const headless = process.env.HEADLESS === 'false' ? false : 'new';

let sharedBrowser: Browser | null = null;

const getBrowser = async () => {
  if (sharedBrowser?.connected) return sharedBrowser;

  sharedBrowser = await puppeteer.launch({
    headless,
    executablePath: chromeExecutable,
    userDataDir: browserProfile,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--lang=pl-PL,pl,en-US,en',
      '--window-size=1365,768',
    ],
  });

  sharedBrowser.on('disconnected', () => {
    sharedBrowser = null;
  });

  return sharedBrowser;
};

const preparePage = async (page: Page) => {
  const browserUserAgent = await page.browser().userAgent();
  const userAgent = browserUserAgent.replace('HeadlessChrome/', 'Chrome/');

  await page.setUserAgent(userAgent);
  await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
  });

  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['pl-PL', 'pl', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    Object.defineProperty(navigator, 'plugins', {
      get: () => [
        { name: 'Chrome PDF Plugin' },
        { name: 'Chrome PDF Viewer' },
        { name: 'Native Client' },
      ],
    });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
  });
};

const isCloudflareChallenge = async (page: Page, response: HTTPResponse | null) => {
  if (response?.status() === 403 && response.headers()['cf-mitigated'] === 'challenge') return true;

  return page.evaluate(() => {
    const title = document.title.toLowerCase();
    const text = document.body?.innerText?.toLowerCase() || '';
    return title.includes('just a moment')
      || text.includes('performing security verification')
      || Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"]'));
  });
};

const navigate = async (page: Page, url: string) => {
  const target = new URL(url);

  // Wejscie przez strone glowna pozwala zachowac cookies i kontekst nawigacji
  // przed otwarciem linku sledzacego /away/.
  if (target.hostname.endsWith('jooble.org') && target.pathname.startsWith('/away/')) {
    await page.goto(`${target.protocol}//${target.hostname}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await new Promise(resolve => setTimeout(resolve, 1500));
  }

  let response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });

  if (await isCloudflareChallenge(page, response)) {
    await new Promise(resolve => setTimeout(resolve, 8000));
    response = await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
  }

  await page.waitForNetworkIdle({ idleTime: 750, timeout: 10000 }).catch(() => undefined);
  return response;
};

app.use(express.json());

const log = (event: string, metadata: Record<string, unknown>) => {
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    event,
    ...metadata,
  }));
};

const serializeError = (error: unknown) => error instanceof Error
  ? { error: error.message, errorType: error.name }
  : { error: String(error), errorType: 'UnknownError' };

const getResponseMetadata = (response: HTTPResponse | null, requestedUrl: string, finalUrl: string) => {
  if (!response) {
    return {
      requestedUrl,
      finalUrl,
      status: null,
    };
  }

  const headers = response.headers();

  return {
    requestedUrl,
    finalUrl,
    responseUrl: response.url(),
    status: response.status(),
    statusText: response.statusText(),
    contentType: headers['content-type'] || null,
    contentLength: headers['content-length'] || null,
    cacheControl: headers['cache-control'] || null,
    fromCache: response.fromCache(),
    remoteAddress: response.remoteAddress(),
  };
};

app.use((req, res, next) => {
  const startedAt = Date.now();

  res.on('finish', () => {
    log('http_response', {
      method: req.method,
      url: req.originalUrl,
      status: res.statusCode,
      contentType: res.getHeader('content-type') || null,
      contentLength: res.getHeader('content-length') || null,
      durationMs: Date.now() - startedAt,
    });
  });

  next();
});

app.get('/scrape', async (req, res) => {
  const url = String(req.query.url || '');
  const wait = Number(req.query.wait || 0);
  const startedAt = Date.now();

  if (!url) {
    return res.status(400).json({ success: false, error: 'Brakuje parametru url' });
  }

  let page: Page | null = null;

  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    await preparePage(page);
    const response = await navigate(page, url);
    if (wait > 0) {
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    const content = await page.content();
    const metadata = await page.evaluate(() => {
      const getMeta = (selector: string) => document.querySelector<HTMLMetaElement>(selector)?.content || null;
      const getLink = (selector: string) => document.querySelector<HTMLLinkElement>(selector)?.href || null;

      return {
        title: document.title || null,
        description: getMeta('meta[name="description"]'),
        canonicalUrl: getLink('link[rel="canonical"]'),
        ogTitle: getMeta('meta[property="og:title"]'),
        ogDescription: getMeta('meta[property="og:description"]'),
        ogSiteName: getMeta('meta[property="og:site_name"]'),
        ogUrl: getMeta('meta[property="og:url"]'),
        ogImage: getMeta('meta[property="og:image"]'),
        twitterTitle: getMeta('meta[name="twitter:title"]'),
        twitterDescription: getMeta('meta[name="twitter:description"]'),
        twitterImage: getMeta('meta[name="twitter:image"]'),
      };
    });
    const finalUrl = page.url();

    const browserStatus = response?.status() ?? null;
    const success = browserStatus !== null && browserStatus >= 200 && browserStatus < 400;
    const responseMetadata = getResponseMetadata(response, url, finalUrl);

    log('scrape_result', {
      success,
      ...responseMetadata,
      durationMs: Date.now() - startedAt,
      ...(success ? {} : { error: `Strona docelowa odpowiedziała statusem HTTP ${browserStatus ?? 'brak'}` }),
    });

    if (!success) {
      return res.status(502).json({
        success: false,
        error: 'Nie udało się pobrać strony',
        details: `Strona docelowa odpowiedziała statusem HTTP ${browserStatus ?? 'brak'}`,
        metadata: responseMetadata,
      });
    }

    res.json({
      success: true,
      html: content,
      metadata: {
        requestedUrl: url,
        finalUrl,
        status: response?.status() || null,
        ...metadata,
        ogUrl: metadata.ogUrl || finalUrl,
      },
    });
  } catch (error) {
    const errorDetails = serializeError(error);
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      event: 'scrape_result',
      success: false,
      requestedUrl: url,
      ...errorDetails,
      durationMs: Date.now() - startedAt,
    }));
    res.status(500).json({ success: false, error: 'Nie udało się pobrać strony', details: errorDetails.error });
  } finally {
    if (page) await page.close();
  }
});

app.post('/execute', async (req, res) => {
  const url = String(req.body.url || 'about:blank');
  const script = String(req.body.script || '');

  if (!script) {
    return res.status(400).json({ error: 'Brakuje parametru script' });
  }

  let page: Page | null = null;

  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    await preparePage(page);
    const response = await navigate(page, url);
    const result = await page.evaluate((code) => eval(code), script);
    log('browser_response', getResponseMetadata(response, url, page.url()));
    res.json({ result });
  } catch (error) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      event: 'execute_error',
      requestedUrl: url,
      error: String(error),
    }));
    if (page) await page.close();
    res.status(500).json({ error: 'Nie udało się wykonać skryptu', details: String(error) });
  }
});

app.get('/', (_req, res) => {
  res.send('Browserless microservice działa. Użyj /scrape?url=... lub POST /execute');
});

app.listen(port, () => {
  console.log(`Serwer uruchomiony na http://localhost:${port}`);
});
