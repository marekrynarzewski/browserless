import express from 'express';
import puppeteer from 'puppeteer';

const app = express();
const port = process.env.PORT ? Number(process.env.PORT) : 3000;

app.get('/scrape', async (req, res) => {
  const url = String(req.query.url || '');

  if (!url) {
    return res.status(400).json({ error: 'Brakuje parametru url' });
  }

  try {
    const browser = await puppeteer.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    const content = await page.content();
    await browser.close();
    res.type('text/html').send(content);
  } catch (error) {
    console.error('Błąd podczas scrapowania:', error);
    res.status(500).json({ error: 'Nie udało się pobrać strony', details: String(error) });
  }
});

app.get('/', (_req, res) => {
  res.send('Browserless microservice działa. Użyj /scrape?url=...');
});

app.listen(port, () => {
  console.log(`Serwer uruchomiony na http://localhost:${port}`);
});
