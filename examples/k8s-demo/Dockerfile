# syntax=docker/dockerfile:1
#
# Multi-stage build. The build context is the repository root:
#   docker build -f examples/k8s-demo/Dockerfile -t redisover-demo:1.0 .

# ---------- Stage 1: build the redisover library from this repo ----------
FROM node:22-alpine AS lib
WORKDIR /lib

# Copy only the dependency manifests first: Docker caches this layer,
# so `npm ci` only runs again when the dependencies change.
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts

COPY src ./src
# Compile TypeScript and pack it the same way it would be published to npm
RUN npm run build && npm pack --ignore-scripts && mv redisover-*.tgz redisover.tgz

# ---------- Stage 2: final image, only what is needed to run ----------
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY examples/k8s-demo/app/package.json ./
COPY --from=lib /lib/redisover.tgz /tmp/redisover.tgz
RUN npm install --omit=dev /tmp/redisover.tgz && npm cache clean --force

COPY examples/k8s-demo/app/server.js ./

# Do not run as root inside the container
USER node
EXPOSE 3000
CMD ["node", "server.js"]
