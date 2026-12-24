# Chess Analyzer — standalone image.
# One command from a fresh clone:  docker compose up -d --build
FROM oven/bun:1

WORKDIR /app

# Install dependencies first so source edits reuse this layer.
# @hatch/space-sdk is deliberately not a dependency: the standalone build
# aliases it to the local shims in standalone/shims (see standalone/build.ts).
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

COPY . .
RUN bun standalone/build.ts

ENV HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "standalone/dist/server.js"]
