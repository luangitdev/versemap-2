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
ARG VITE_USE_GEMINI
ARG VITE_GEMINI_API_URL
ARG VITE_GEMINI_MODEL
ARG VITE_GEMINI_API_KEY
ARG VITE_GEMINI_BEARER_TOKEN
ENV VITE_USE_GEMINI=${VITE_USE_GEMINI}
ENV VITE_GEMINI_API_URL=${VITE_GEMINI_API_URL}
ENV VITE_GEMINI_MODEL=${VITE_GEMINI_MODEL}
ENV VITE_GEMINI_API_KEY=${VITE_GEMINI_API_KEY}
ENV VITE_GEMINI_BEARER_TOKEN=${VITE_GEMINI_BEARER_TOKEN}

RUN npm run build

# Production image: serve with nginx
FROM nginx:stable-alpine
COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
