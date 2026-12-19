# Headstarr - no npm dependencies, so the image is just Node + the source.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

# Config (and, by default, the state file next to it) live in /config.
VOLUME /config
EXPOSE 8097

USER node
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:8097/health || exit 1

CMD ["node", "src/index.js", "/config/headstarr.config.json"]
