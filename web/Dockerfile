FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV API_URL=http://api:4101
# The build cache is only of use to a later build, never to the running site.
RUN npm run build && rm -rf .next/cache

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json next.config.mjs ./
RUN npm ci --omit=dev && npm cache clean --force
# Owned by the unprivileged user as it is copied, so no second copy is made to change owner.
COPY --from=build --chown=node:node /app/.next ./.next
USER node
EXPOSE 4100
CMD ["npm", "run", "start"]
