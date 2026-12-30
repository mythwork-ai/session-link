FROM node:24-slim AS build
WORKDIR /src
COPY worker/package.json worker/package-lock.json worker/
RUN cd worker && npm ci
COPY worker worker
COPY fly/build.mjs fly/
RUN node fly/build.mjs

FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY fly/package.json fly/package-lock.json ./
RUN npm ci --omit=dev
COPY .env.prod fly/server.mjs fly/gateway.mjs fly/runtime.mjs ./
COPY --from=build /src/fly/dist ./dist
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
EXPOSE 8080
CMD ["sh", "-c", "chown -R node:node /data && HOME=/home/node exec setpriv --reuid=node --regid=node --init-groups node server.mjs"]
