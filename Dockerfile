FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN apk add --no-cache python3 && npm ci --omit=dev && mkdir /data && chown node:node /data
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node demo ./demo
USER node
ENV NODE_ENV=production PORT=19283 RATE_LIMIT=12000
EXPOSE 19283
CMD ["node", "src/server.js"]
