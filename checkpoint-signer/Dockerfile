FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

ENV PORT=8080 \
    CHECKPOINT_KEY_PATH=/data/ed25519.pkcs8.pem \
    NODE_ENV=production

EXPOSE 8080

CMD ["node", "src/server.js"]
