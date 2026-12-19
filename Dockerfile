FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY --chown=node:node . .
USER node
EXPOSE 3000
CMD ["node", "src/server.mjs"]
