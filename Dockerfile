# --- build: kompilacja TypeScript ---
FROM node:20-bookworm-slim AS build
WORKDIR /app
# Chrome instalujemy osobno (google-chrome-stable), więc puppeteer nie pobiera swojego.
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# --- runtime ---
FROM node:20-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates wget fonts-liberation fonts-noto-color-emoji \
 && wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
 && apt-get install -y --no-install-recommends /tmp/chrome.deb \
 && rm -f /tmp/chrome.deb && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    CHROME_EXECUTABLE=/usr/bin/google-chrome \
    BROWSER_PROFILE=/data/profile \
    PUPPETEER_SKIP_DOWNLOAD=true

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /data/profile && chown -R node:node /data

USER node
EXPOSE 3000
# Profil jest na wolumenie: po twardym zatrzymaniu kontenera zostaje
# SingletonLock, przez który Chrome odmówiłby startu.
CMD ["sh", "-c", "rm -f /data/profile/Singleton*; exec node dist/index.js"]
