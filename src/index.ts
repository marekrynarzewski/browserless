import express from 'express';
import puppeteer from 'puppeteer';

const app = express();
const port = process.env.PORT ? Number(process.env.PORT) : 3000;

app.use(express.json());

app.get('/scrape', async (req, res) => {
  const url = String(req.query.url || '');
  const wait = Number(req.query.wait || 0);

  if (!url) {
    return res.status(400).json({ error: 'Brakuje parametru url' });
  }

  try {
    const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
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
    await browser.close();
    res.json({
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
    console.error('Błąd podczas scrapowania:', error);
    res.status(500).json({ error: 'Nie udało się pobrać strony', details: String(error) });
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
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    const result = await page.evaluate((code) => eval(code), script);
    await browser.close();
    res.json({ result });
  } catch (error) {
    console.error('Błąd podczas wykonywania skryptu:', error);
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
