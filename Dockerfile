# Aethen server. Build: docker build -t aethen .   Run: see GO-LIVE.md
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5940 AETHEN_DATA=/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY web ./web
COPY policy.yaml ./
# SealAnchor ABI and bytecode (committed), for `cli deploy` inside the container
COPY contracts/artifacts/contracts/SealAnchor.sol/SealAnchor.json ./contracts/artifacts/contracts/SealAnchor.sol/SealAnchor.json
RUN mkdir -p /data /backups && chown node:node /data /backups
USER node
VOLUME ["/data", "/backups"]
EXPOSE 5940
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz',{headers:{host:'127.0.0.1:'+process.env.PORT}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.ts"]
