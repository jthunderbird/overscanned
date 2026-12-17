# Overscanned: static web app + ROM library + save sync. No build step and no extra packages:
# the WebAssembly core (snes9x) is prebuilt in web/public/core (rebuild with ./build.sh + the Emscripten SDK).
FROM node:22-alpine
WORKDIR /app
COPY server/ server/
COPY web/public/ web/public/
RUN mkdir -p /roms /data && chown -R node:node /data
ENV PORT=8080 HTTPS_PORT=8443 PUBLIC_HTTPS_PORT=8443 NODE_ENV=production \
    ROM_DIR=/roms SAVE_DIR=/data/saves TLS_CERT=/data/certs/cert.pem TLS_KEY=/data/certs/key.pem
USER node
EXPOSE 8080 8443
VOLUME ["/roms", "/data"]
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/api/info >/dev/null || exit 1
CMD ["node", "/app/server/server.mjs"]
