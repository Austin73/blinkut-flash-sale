# One Dockerfile for every app: docker build --build-arg APP=inventory .
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY libs libs
COPY apps apps
ARG APP
RUN npx nest build "$APP" && npm prune --omit=dev

# Runtime stage: no compiler, no dev dependencies, no source.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
ARG APP
ENV ENTRY=dist/apps/${APP}/src/main.js
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
USER node
# exec: node becomes PID 1, so it gets Docker's SIGTERM and closes pools cleanly.
CMD ["sh", "-c", "exec node \"$ENTRY\""]
