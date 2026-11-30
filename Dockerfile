FROM node:24-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-slim
COPY --from=build /build/dist /app
RUN install -d -o node -g node -m 700 /data
USER node
ENV NODE_ENV=production DENEB_DATA=/data DENEB_HTTPS_PORT=8443 DENEB_HTTP_PORT=8080
VOLUME /data
EXPOSE 8443 8080
HEALTHCHECK --interval=30s --start-period=10s CMD ["node", "-e", "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; const url = process.env.DENEB_MODE === 'proxy' ? 'http://127.0.0.1:' + process.env.DENEB_HTTP_PORT : 'https://127.0.0.1:' + process.env.DENEB_HTTPS_PORT; fetch(url + '/health').then((answer) => process.exit(answer.ok ? 0 : 1), () => process.exit(1));"]
CMD ["node", "/app/server/main.js"]
