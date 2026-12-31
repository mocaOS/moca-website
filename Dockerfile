# --- Stage 1: Install dependencies ---
FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

# --- Stage 2: Build the application ---
FROM node:20-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# NEXT_PUBLIC_* vars are inlined by Next at build time; accept them as build
# args so Coolify can pass them from the application env. Everything else
# (branding, Cortex config) is read at runtime from the container environment.
ARG NEXT_PUBLIC_SITE_URL=https://museumofcryptoart.com
ARG NEXT_PUBLIC_REOWN_PROJECT_ID=
ARG NEXT_PUBLIC_GUIDE_API_URL=
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
ENV NEXT_PUBLIC_REOWN_PROJECT_ID=$NEXT_PUBLIC_REOWN_PROJECT_ID
ENV NEXT_PUBLIC_GUIDE_API_URL=$NEXT_PUBLIC_GUIDE_API_URL
RUN npm run build

# --- Stage 3: Production runner ---
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3331
ENV HOSTNAME=0.0.0.0

# Coolify's Dockerfile healthcheck probes the container with curl (falling back
# to busybox wget, which can't reach an IPv4-only listener via `localhost`).
RUN apk add --no-cache curl

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Copy standalone output (includes traced node_modules).
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs

EXPOSE 3331

CMD ["node", "server.js"]
