import express from 'express';
import puppeteer from 'puppeteer';
import type { HTTPResponse } from 'puppeteer';

const app = express();
const port = process.env.PORT ? Number(process.env.PORT) : 3000;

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

  let browser;

  try {
    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36');
    const response = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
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
    if (browser) await browser.close();
  }
});

app.post('/execute', async (req, res) => {
  const url = String(req.body.url || 'about:blank');
  const script = String(req.body.script || '');

  if (!script) {
    return res.status(400).json({ error: 'Brakuje parametru script' });
  }

  let browser;

  try {
    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36');
    const response = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    const result = await page.evaluate((code) => eval(code), script);
    log('browser_response', getResponseMetadata(response, url, page.url()));
    await browser.close();
    res.json({ result });
  } catch (error) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      event: 'execute_error',
      requestedUrl: url,
      error: String(error),
    }));
    if (browser) await browser.close();
    res.status(500).json({ error: 'Nie udało się wykonać skryptu', details: String(error) });
  }
});

app.get('/', (_req, res) => {
  res.send('Browserless microservice działa. Użyj /scrape?url=... lub POST /execute');
});

app.listen(port, () => {
  console.log(`Serwer uruchomiony na http://localhost:${port}`);
});
