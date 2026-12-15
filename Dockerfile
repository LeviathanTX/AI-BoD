# AI-BoD on Google Cloud Run.
# Stage 1 builds the React app; stage 2 runs a small Node server that serves
# the build and the /api handlers.

FROM node:22-slim AS build
WORKDIR /app
ENV HUSKY=0 CI=false
COPY package.json package-lock.json ./
COPY public ./public
RUN npm ci --no-audit --no-fund
COPY . .
# Public client settings only. Never pass API keys here: anything named
# REACT_APP_* ends up in the browser bundle.
ARG REACT_APP_SUPABASE_URL
ARG REACT_APP_SUPABASE_ANON_KEY
ARG REACT_APP_ENV=production
ENV REACT_APP_SUPABASE_URL=$REACT_APP_SUPABASE_URL \
    REACT_APP_SUPABASE_ANON_KEY=$REACT_APP_SUPABASE_ANON_KEY \
    REACT_APP_ENV=$REACT_APP_ENV \
    REACT_APP_BYPASS_AUTH=false
RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY api ./api
COPY --from=build /app/build ./build
USER node
EXPOSE 8080
CMD ["node", "server/index.mjs"]
