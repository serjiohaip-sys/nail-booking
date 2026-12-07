FROM node:22-alpine
ENV NODE_ENV=production TZ=Asia/Almaty DATA_DIR=/data PORT=3000
RUN apk add --no-cache tzdata
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
VOLUME /data
EXPOSE 3000
CMD ["node", "--no-warnings", "server.js"]
