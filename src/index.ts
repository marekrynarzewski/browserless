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

let browserPromise: Promise<Browser> | null = null;

// Wspólna obietnica uruchomienia: równoległe żądania (np. kilka kategorii
// z n8n naraz) nie mogą startować kilku Chrome'ów na tym samym profilu.
const launchBrowser = async () => {
  const browser = await puppeteer.launch({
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

  browser.on('disconnected', () => {
    browserPromise = null;
  });

  return browser;
};

const getBrowser = async () => {
  if (browserPromise) {
    const browser = await browserPromise.catch(() => null);
    if (browser?.connected) return browser;
  }

  browserPromise = launchBrowser();
  browserPromise.catch(() => {
    browserPromise = null;
  });
  return browserPromise;
};

const preparePage = async (page: Page) => {
  const browserUserAgent = await page.browser().userAgent();
  const userAgent = browserUserAgent.replace('HeadlessChrome/', 'Chrome/');

  await page.setUserAgent(userAgent);
  await page.setViewport({ width: 1365, height: 768, deviceScaleFactor: 1 });
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
  });

  // Bez ręcznych nadpisań navigator.* (platform, plugins itd.): plugin stealth
  // robi to spójnie, a niespójny fingerprint (np. platform=Win32 przy UA z
  // Linuksa) sprawia, że Cloudflare odrzuca cf_clearance przy kolejnych żądaniach.
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const CHALLENGE_TIMEOUT_MS = Number(process.env.CHALLENGE_TIMEOUT_MS || 25000);

// Sprawdza wyłącznie stan DOM. W trakcie przekierowania kontekst strony
// bywa niszczony; wtedy traktujemy stronę jako nadal "w trakcie" challenge.
const isChallengePage = (page: Page) => page.evaluate(() => {
  const title = document.title.toLowerCase();
  const text = document.body?.innerText?.toLowerCase() || '';
  return title.includes('just a moment')
    || title.includes('chwileczkę')
    || text.includes('performing security verification')
    || text.includes('checking your browser')
    || Boolean(document.querySelector('#challenge-form, #challenge-running, iframe[src*="challenges.cloudflare.com"]'));
}).catch(() => true);

const isChallengeResponse = (response: HTTPResponse | null) => Boolean(
  response
  && [403, 429, 503].includes(response.status())
  && (response.headers()['cf-mitigated'] === 'challenge' || response.headers()['server'] === 'cloudflare'),
);

// Cloudflare sam przechodzi challenge i przeładowuje stronę. Reload z naszej
// strony restartuje go od zera, więc tylko czekamy. Za rozwiązany uznajemy go
// dopiero, gdy przyszedł dokument bez błędu i DOM nie jest już stroną
// challenge (w trakcie przekierowań bywa chwila z pustą stroną).
const waitForChallenge = async (
  page: Page,
  getLastResponse: () => HTTPResponse | null,
  timeoutMs: number,
) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1000);
    const status = getLastResponse()?.status() ?? 0;
    if (status >= 200 && status < 400 && !(await isChallengePage(page))) return true;
  }
  return false;
};

type NavigationResult = {
  response: HTTPResponse | null;
  challengeSolved: boolean | null; // null = nie było challenge
};

const navigate = async (page: Page, url: string): Promise<NavigationResult> => {
  const target = new URL(url);

  // Ostatnia odpowiedź dokumentu w głównej ramce: po przejściu challenge to
  // ona (a nie pierwsza 403) mówi, co faktycznie się załadowało.
  let lastDocumentResponse: HTTPResponse | null = null;
  const onResponse = (response: HTTPResponse) => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      lastDocumentResponse = response;
    }
  };
  page.on('response', onResponse);

  try {
    // Wejscie przez strone glowna pozwala zachowac cookies i kontekst nawigacji
    // przed otwarciem linku sledzacego /away/.
    if (target.hostname.endsWith('jooble.org') && target.pathname.startsWith('/away/')) {
      await page.goto(`${target.protocol}//${target.hostname}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
      await sleep(1500);
    }

    const initial = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    lastDocumentResponse = initial ?? lastDocumentResponse;

    let challengeSolved: boolean | null = null;
    if (isChallengeResponse(initial) || await isChallengePage(page)) {
      log('challenge_detected', { requestedUrl: url, status: initial?.status() ?? null });
      challengeSolved = await waitForChallenge(page, () => lastDocumentResponse, CHALLENGE_TIMEOUT_MS);
      log('challenge_result', { requestedUrl: url, solved: challengeSolved });
    }

    await page.waitForNetworkIdle({ idleTime: 500, timeout: 5000 }).catch(() => undefined);
    return { response: lastDocumentResponse, challengeSolved };
  } finally {
    page.off('response', onResponse);
  }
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

const closePage = async (page: Page | null) => {
  if (page && !page.isClosed()) await page.close().catch(() => undefined);
};

const MAX_WAIT_MS = 30000;

app.get('/scrape', async (req, res) => {
  const url = String(req.query.url || '');
  const wait = Math.min(Math.max(Number(req.query.wait) || 0, 0), MAX_WAIT_MS);
  // format=html zwraca surowy HTML (np. dla n8n z responseFormat: text);
  // domyślnie zwracany jest JSON jak dotąd.
  const asHtml = String(req.query.format || '').toLowerCase() === 'html';
  const startedAt = Date.now();

  if (!url) {
    return res.status(400).json({ success: false, error: 'Brakuje parametru url' });
  }
  try {
    new URL(url);
  } catch {
    return res.status(400).json({ success: false, error: 'Nieprawidłowy parametr url' });
  }

  let page: Page | null = null;

  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    await preparePage(page);
    const { response, challengeSolved } = await navigate(page, url);
    if (wait > 0) await sleep(wait);

    const content = await page.content();
    const finalUrl = page.url();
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

    const status = response?.status() ?? null;
    const responseMetadata = { ...getResponseMetadata(response, url, finalUrl), challengeSolved };

    let failure: string | null = null;
    if (challengeSolved === false) {
      failure = `Nie udało się przejść zabezpieczenia Cloudflare w ${CHALLENGE_TIMEOUT_MS} ms`;
    } else if (status === null || status < 200 || status >= 400) {
      failure = `Strona docelowa odpowiedziała statusem HTTP ${status ?? 'brak'}`;
    }

    log('scrape_result', {
      success: !failure,
      ...responseMetadata,
      htmlLength: content.length,
      durationMs: Date.now() - startedAt,
      ...(failure ? { error: failure } : {}),
    });

    if (failure) {
      return res.status(502).json({
        success: false,
        error: 'Nie udało się pobrać strony',
        details: failure,
        metadata: responseMetadata,
      });
    }

    if (asHtml) {
      res.set({
        'X-Final-Url': encodeURI(finalUrl),
        'X-Target-Status': String(status),
      });
      return res.type('html').send(content);
    }

    res.json({
      success: true,
      html: content,
      metadata: {
        requestedUrl: url,
        finalUrl,
        status,
        challengeSolved,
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
    await closePage(page);
  }
});

app.post('/execute', async (req, res) => {
  const url = String(req.body?.url || 'about:blank');
  const script = String(req.body?.script || '');

  if (!script) {
    return res.status(400).json({ error: 'Brakuje parametru script' });
  }

  let page: Page | null = null;

  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    await preparePage(page);
    const { response } = await navigate(page, url);
    const result = await page.evaluate((code) => eval(code), script);
    log('browser_response', getResponseMetadata(response, url, page.url()));
    res.json({ result });
  } catch (error) {
    const errorDetails = serializeError(error);
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      event: 'execute_error',
      requestedUrl: url,
      ...errorDetails,
    }));
    res.status(500).json({ error: 'Nie udało się wykonać skryptu', details: errorDetails.error });
  } finally {
    await closePage(page);
  }
});

app.get('/', (_req, res) => {
  res.send('Browserless microservice działa. Użyj /scrape?url=... lub POST /execute');
});

app.listen(port, () => {
  console.log(`Serwer uruchomiony na http://localhost:${port}`);
});
