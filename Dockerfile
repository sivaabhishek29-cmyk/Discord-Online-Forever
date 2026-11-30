# Debian 13 ("trixie") is needed: the video add-ons are built for its system
# libraries, and it provides ffmpeg.
FROM node:22-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# yt-dlp fetches the videos behind YouTube links (VIDEO_URL). Without it the
# app still runs and plays the backup video, so a failed download here does
# not fail the build.
RUN case "$(dpkg --print-architecture)" in arm64) asset=yt-dlp_linux_aarch64 ;; *) asset=yt-dlp_linux ;; esac \
  && (curl -fsSL --retry 3 -o /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$asset" \
    && chmod 755 /usr/local/bin/yt-dlp \
    && yt-dlp --version) \
  || (rm -f /usr/local/bin/yt-dlp; echo "yt-dlp could not be installed; YouTube links will not work")

WORKDIR /app

COPY package*.json .npmrc ./
RUN npm ci --omit=dev

COPY . .

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "index.js"]
