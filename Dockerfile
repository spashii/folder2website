# The staff review server (see "Staff review server" in README.md). Configure it with
# environment variables; /data holds its working copy of the docs and is safe to lose.
FROM oven/bun:1.4.4-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
RUN mkdir -p /data && chown bun:bun /data
USER bun
ENV NODE_ENV=production
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=30s --timeout=5s CMD bun -e "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["bun", "/app/index.ts", "/data", "--review-server", "--port", "8080"]
