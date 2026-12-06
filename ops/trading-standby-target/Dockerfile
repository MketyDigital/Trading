FROM node:22-bookworm-slim
WORKDIR /probe
COPY cloudflare-v2/package.json cloudflare-v2/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY ops/trading-replica-vpc/private-origin.mjs ./
COPY ops/trading-standby-target/bootstrap.mjs ./
COPY cloudflare-v2/src/persistence/trading_dirty_keys.js cloudflare-v2/src/persistence/trading_rebaseline_scope.js cloudflare-v2/src/persistence/trading_standby_target_install.js ./persistence/
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
USER node
CMD ["node","bootstrap.mjs"]
