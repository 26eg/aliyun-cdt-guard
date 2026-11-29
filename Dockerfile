FROM node:22-alpine

WORKDIR /app

COPY package.json tsconfig.json ./
COPY migrations ./migrations
COPY src ./src

RUN mkdir -p /data && chown -R node:node /app /data

USER node

ENV HOST=0.0.0.0
ENV PORT=8787
ENV DB_PATH=/data/cdt-guard.db

EXPOSE 8787

CMD ["node", "--disable-warning=ExperimentalWarning", "--experimental-transform-types", "src/node-server.ts"]
