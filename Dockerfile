FROM node:24.24.0-slim

WORKDIR /app

# Debian's packages over HTTPS, with the fixed apt, before the first apt-get (ops I-1152)
COPY apt-https.sh /tmp/apt-https.sh
RUN sh /tmp/apt-https.sh && rm /tmp/apt-https.sh

# Copy dependency files
COPY package.json package-lock.json ./

# Install Node.js dependencies (skip postinstall: no Playwright browser download). Dev dependencies stay out:
# pdfjs-dist only reads the export tests' PDFs (ops I-1313).
RUN npm ci --ignore-scripts --omit=dev

# The system libraries and fonts Playwright's Chromium needs (libnss3, libatk, emoji and CJK fonts, etc.)
RUN npx playwright install-deps chromium

# The browser: Chrome for Testing's headless shell at a pinned build (ops I-1114), the kind Playwright runs for
# headless Chromium; guarded-browser.mjs launches the file CHROMIUM_EXECUTABLE_PATH names
COPY install-chrome-headless-shell.sh /tmp/install-chrome-headless-shell.sh
RUN sh /tmp/install-chrome-headless-shell.sh && rm /tmp/install-chrome-headless-shell.sh
ENV CHROMIUM_EXECUTABLE_PATH=/opt/chrome-headless-shell-linux64/chrome-headless-shell

# Copy application code
COPY . .

# Enforce TLS 1.3 minimum for Node.js outbound HTTPS clients and verify the base image's OpenSSL 3.5
# defaults to X25519MLKEM768 first in ClientHello supported_groups and key_share.
ENV NODE_OPTIONS=--tls-min-v1.3
RUN node --input-type=module -e "import { verifyRuntimePqTls } from './tls-policy.mjs'; const r = await verifyRuntimePqTls({ requireMinTls13Default: true }); console.log('[TLS] verified', JSON.stringify({ openssl: r.openssl, minVersion: r.defaultMinVersion, firstGroup: '0x' + r.defaultClientHello.groups[0].toString(16) }));"

# Chromium's sandbox is on (guarded-browser.mjs) and refuses to run as root, so
# the service runs as the image's unprivileged `node` user (ops I-602). On Linux
# the sandbox needs user namespaces: Cloud Run's second-generation environment.
USER node

# Cloud Run injects PORT; server.mjs already reads process.env.PORT
EXPOSE 3002

CMD ["node", "server.mjs"]
