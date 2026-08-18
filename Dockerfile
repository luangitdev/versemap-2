# Multi-stage build for Vite + React
FROM node:18-alpine AS builder
WORKDIR /app

# install dependencies (use package-lock if present)
COPY package*.json ./
# Use `npm ci` when a lockfile exists, otherwise fall back to `npm install`
RUN if [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then \
			npm ci --prefer-offline --no-audit --progress=false; \
		else \
			npm install --no-audit --silent; \
		fi

# copy sources and build
COPY . .

# allow build-time VITE_ args via build-args
ARG VITE_BASE44_APP_ID
ARG VITE_BASE44_APP_BASE_URL
ENV VITE_BASE44_APP_ID=${VITE_BASE44_APP_ID}
ENV VITE_BASE44_APP_BASE_URL=${VITE_BASE44_APP_BASE_URL}
# LLM keys are NEVER passed as build args. The frontend proxies all LLM calls through the server.
ARG VITE_USE_GEMINI
ARG VITE_GEMINI_API_URL
ARG VITE_GEMINI_MODEL
ENV VITE_USE_GEMINI=${VITE_USE_GEMINI}
ENV VITE_GEMINI_API_URL=${VITE_GEMINI_API_URL}
ENV VITE_GEMINI_MODEL=${VITE_GEMINI_MODEL}

RUN npm run build

# Production image: serve with nginx as non-root
FROM nginx:stable-alpine
COPY --from=builder --chown=nginx:nginx /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
RUN chown -R nginx:nginx /var/cache/nginx /var/log/nginx /etc/nginx/conf.d && \
    touch /var/run/nginx.pid && chown nginx:nginx /var/run/nginx.pid
USER nginx
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
