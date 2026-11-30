FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations
# Created here so the mounted volume belongs to the unprivileged user.
RUN mkdir -p /data/uploads && chown -R node:node /data
USER node
EXPOSE 4101
CMD ["npm", "run", "start:prod"]
