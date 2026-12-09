# The portal: one front door for the estate. No dependencies, plain ESM.
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY web ./web
EXPOSE 9000 9101 9102 9103 9104 9105
CMD ["node", "server/index.mjs"]
