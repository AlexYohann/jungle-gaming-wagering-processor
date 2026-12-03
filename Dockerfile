# One image for every process (api, worker, init). Bun runs the TypeScript sources directly:
# no build step, and tsconfig.json ships with the image because Bun reads the decorator
# settings (experimentalDecorators / emitDecoratorMetadata) from it at runtime.
FROM oven/bun:1.4.5-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts

USER bun
