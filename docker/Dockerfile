FROM node:22-trixie-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 make g++ libraw-dev && rm -rf /var/lib/apt/lists/*
ENV npm_config_nodedir=/usr/local CI=true
WORKDIR /app/packages/@filmgallery/libraw-native
COPY packages/@filmgallery/libraw-native/ ./
RUN npm ci --ignore-scripts && npm run build && npm prune --omit=dev --ignore-scripts
RUN install -D build/Release/raw_native.node /opt/filmgallery/libraw_native.node
WORKDIR /app/server
COPY packages/shared/ /app/packages/shared/
COPY server/package*.json ./
RUN apt-get update && apt-get install -y --no-install-recommends python3-setuptools \
    && npm ci --omit=dev --legacy-peer-deps

FROM node:22-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl perl tzdata libraw23t64 util-linux && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1001 filmgallery && useradd --uid 1001 --gid 1001 --create-home filmgallery
ENV NODE_ENV=production SERVER_MODE=nas PORT=4000 DATA_ROOT=/srv/filmgallery \
    FG_TLS_DISABLE=1 FG_LAN_HTTP=0
WORKDIR /app/server
COPY server/ ./
COPY --from=builder /app/server/node_modules ./node_modules
COPY --from=builder /app/packages/shared /app/packages/shared
COPY --from=builder /app/packages/@filmgallery/libraw-native/package.json /app/packages/@filmgallery/libraw-native/package.json
COPY --from=builder /app/packages/@filmgallery/libraw-native/lib /app/packages/@filmgallery/libraw-native/lib
COPY --from=builder /opt/filmgallery/libraw_native.node /app/packages/@filmgallery/libraw-native/build/Release/libraw_native.node
COPY docker/entrypoint.sh /usr/local/bin/filmgallery-start
RUN chmod 755 /usr/local/bin/filmgallery-start && mkdir -p /srv/filmgallery
USER 1001:1001
RUN node -e "require('@filmgallery/shared/serverCapabilities'); require('sqlite3'); require('sharp'); const raw = require('@filmgallery/libraw-native'); if (!raw.isAvailable()) throw raw.getLoadError(); console.log(raw.getVersion())"
RUN node --input-type=module -e "await import('./services/pi-ui/planner.mjs')"
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s \
    CMD curl --fail --silent http://127.0.0.1:4000/api/health || exit 1
ENTRYPOINT ["filmgallery-start"]
CMD ["node", "server.js"]
