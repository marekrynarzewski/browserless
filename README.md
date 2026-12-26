# Browserless microservice

Mały serwis HTTP (Node.js + TypeScript + Puppeteer), który otwiera stronę w prawdziwym Chrome i zwraca jej HTML. Służy workflowom n8n do pobierania stron chronionych przez Cloudflare, np. ofert z Useme.

- Do Puppeteera podpięty jest `puppeteer-extra-plugin-stealth`.
- Serwis czeka, aż kontrola Cloudflare („Just a moment…”) przejdzie sama. Nie przeładowuje strony, bo to restartuje kontrolę.
- Jedna współdzielona przeglądarka otwiera każde żądanie w osobnej karcie, najwyżej `MAX_CONCURRENT_PAGES` naraz. Pozostałe czekają w kolejce.
- Gdy klient się rozłączy (np. timeout w n8n), jego żądanie wypada z kolejki, a otwarta karta jest zamykana.
- Bezczynna przeglądarka zamyka się po `BROWSER_IDLE_MS` i startuje przy następnym żądaniu.
- Trwały profil przeglądarki (`BROWSER_PROFILE`) zachowuje ciasteczko `cf_clearance` między żądaniami i restartami.

> ⚠️ `POST /execute` wykonuje dowolny JavaScript w przeglądarce. Nie wystawiaj usługi publicznie. W Dockerze port jest domyślnie przypięty do `127.0.0.1`, a w portfolio nie ma go wcale.

## API

### `GET /scrape`

| Parametr | Opis |
|---|---|
| `url` | **wymagany**, adres strony (zakodowany w URL) |
| `format` | `html` zwraca surowy HTML; brak parametru zwraca JSON |
| `wait` | dodatkowe czekanie po załadowaniu, w ms (maks. 30000) |

**`format=html`**: odpowiedź `text/html` z treścią strony oraz nagłówkami `X-Final-Url` i `X-Target-Status`. Tego trybu używaj w n8n z `responseFormat: text`. W trybie JSON n8n dostaje HTML jako tekst JSON-a z cudzysłowami zamienionymi na `\"`, więc regexy po `href="…"` nic nie znajdą.

**Domyślnie (JSON):**

```json
{
  "success": true,
  "html": "<!DOCTYPE html>…",
  "metadata": {
    "requestedUrl": "…", "finalUrl": "…", "status": 200, "challengeSolved": true,
    "title": "…", "description": "…", "canonicalUrl": "…",
    "ogTitle": "…", "ogDescription": "…", "ogSiteName": "…", "ogUrl": "…", "ogImage": "…",
    "twitterTitle": "…", "twitterDescription": "…", "twitterImage": "…"
  }
}
```

`challengeSolved` ma wartość `null`, gdy strona nie pokazała kontroli Cloudflare.

**Błędy:**

| Kod | Kiedy |
|---|---|
| `400` | brak `url` albo nieprawidłowy adres |
| `502` | strona odpowiedziała statusem spoza 2xx/3xx albo kontrola Cloudflare nie przeszła w `CHALLENGE_TIMEOUT_MS` (szczegóły w `details`) |
| `500` | błąd przeglądarki lub nawigacji |

Przykład:

```bash
curl 'http://localhost:3010/scrape?format=html&url=https%3A%2F%2Fuseme.com%2Fpl%2Fjobs%2Fcategory%2Fprace-biurowe%252C40%2F'
```

### `POST /execute`

Otwiera `url` (domyślnie `about:blank`) i wykonuje na stronie `script`. Wynik musi dać się zapisać jako JSON.

```bash
curl -X POST http://localhost:3010/execute \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com","script":"document.title"}'
# {"result":"Example Domain"}
```

### `GET /`

Prosta odpowiedź tekstowa: sprawdza, czy serwis działa. Używa jej healthcheck Dockera.

## Zmienne środowiskowe

| Zmienna | Domyślnie | Opis |
|---|---|---|
| `PORT` | `3000` | port HTTP serwisu (w kontenerze zawsze 3000) |
| `BROWSER_PROFILE` | `/tmp/browserless-profile-<pid>` (w Dockerze `/data/profile`) | katalog profilu Chrome; ustaw stały, żeby ciasteczka Cloudflare przetrwały restart |
| `CHROME_EXECUTABLE` | `/usr/bin/google-chrome` | ścieżka do Chrome |
| `HEADLESS` | tryb headless | `false` uruchamia okno przeglądarki (przydatne do debugowania) |
| `CHALLENGE_TIMEOUT_MS` | `25000` | ile maksymalnie czekać na przejście kontroli Cloudflare |
| `MAX_CONCURRENT_PAGES` | `2` | ile kart może być otwartych naraz |
| `BROWSER_IDLE_MS` | `120000` | po jakim czasie bezczynności zamknąć Chrome; `0` wyłącza |

W Dockerze wartości ustawia się w `.env`. Wzór z zalecanymi wartościami: `cp .env.dist .env`.

Tylko dla `docker-compose.yml`:

| Zmienna | Domyślnie | Opis |
|---|---|---|
| `BROWSERLESS_BIND_IP` | `127.0.0.1` | adres, na którym publikowany jest port |
| `BROWSERLESS_PORT` | `3010` | port na hoście (3000 zajmuje Perplexica) |
| `BROWSERLESS_MEM_LIMIT` | `1g` | limit pamięci kontenera |

## Uruchomienie

### Lokalnie (dev)

Wymaga Node.js 20+ i zainstalowanego Google Chrome.

```bash
npm install
PORT=3010 BROWSER_PROFILE=~/.cache/browserless-profile npm run dev   # ts-node-dev z przeładowaniem
npm run build && npm start                                            # wersja skompilowana (dist/)
```

### Docker, tryb samodzielny

```bash
docker compose up -d --build
curl http://127.0.0.1:3010/
```

Obraz instaluje `google-chrome-stable` (amd64) i waży około 1,3 GB. Profil przeglądarki leży w wolumenie `profile`. Przy starcie kontener usuwa pozostawione blokady profilu (`Singleton*`), bo bez tego Chrome nie wystartuje po twardym zatrzymaniu.

### W portfolio (lokalnie i na mikrusie)

W repo `portfolio` projekt jest submodułem `bitbucket/packages/browserless`. Nakładka `bitbucket/builds/browserless/docker-compose-portfolio.yaml` zdejmuje port z hosta i podpina usługę do sieci `portfolio_edge` i `portfolio_app` z aliasem `browserless`.

```bash
cd bitbucket
npm run nx -- run browserless:build   # zbudowanie i uruchomienie (wywoływane też w scripts/deploy.sh)
npm run nx -- run browserless:dev     # uruchomienie bez przebudowy
npm run nx -- run browserless:logs
npm run nx -- run browserless:down
```

## Użycie w n8n

W węźle HTTP Request:

- **URL:** `http://browserless:3000/scrape`, gdy n8n jest w sieci `portfolio_edge`. W trybie samodzielnym z n8n w Dockerze: `http://host.docker.internal:3010/scrape`.
- **Query:** `url` = `{{ $json.url }}`, `format` = `html`
- **Response format:** `Text`, czyli HTML trafia do `$json.data`.
- **Timeout:** około 60000 ms. Pierwsze wejście z kontrolą Cloudflare trwa 5–10 s. Czekanie w kolejce też się wlicza.
- **Batching:** przy wielu adresach ustaw *Options → Batching* na 1 element z odstępem 1000 ms. Bez tego n8n wysyła wszystkie żądania naraz i te z końca kolejki przekroczą timeout.

## Logi

Serwis pisze na stdout po jednym JSON-ie na linię. Rodzaje zdarzeń:

| Zdarzenie | Co oznacza |
|---|---|
| `http_response` | każde żądanie do serwisu |
| `scrape_result` | wynik pobierania: status, `finalUrl`, `htmlLength`, czas, błąd |
| `challenge_detected`, `challenge_result` | wykrycie kontroli Cloudflare i to, czy przeszła |
| `browser_idle_closed` | zamknięcie bezczynnej przeglądarki |
| `browser_response`, `execute_error` | `/execute` |

## Uwagi o Cloudflare

- **Nie nadpisuj ręcznie `navigator.*`** (`platform`, `plugins`, `hardwareConcurrency`). Niespójny fingerprint, np. `platform=Win32` przy User-Agencie z Linuksa, sprawia, że pierwsze żądanie przechodzi, a każde kolejne utyka na kontroli. Spójne maskowanie zapewnia plugin stealth.
- **Adres IP ma znaczenie.** Z IP serwerowni (np. VPS) Cloudflare może wymagać kontroli interaktywnej, której ten serwis nie rozwiąże. Wtedy `/scrape` zwraca 502 z opisem w `details`.
- **Wejście na linki `jooble.org/away/…`** odbywa się najpierw przez stronę główną Jooble, żeby zachować ciasteczka.
