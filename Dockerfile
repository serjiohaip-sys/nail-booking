FROM node:22-alpine
ENV NODE_ENV=production TZ=Asia/Almaty DATA_DIR=/data PORT=3000
RUN apk add --no-cache tzdata
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "--no-warnings", "server.js"]
