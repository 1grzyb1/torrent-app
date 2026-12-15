# Jellyfin with the torrent search built in: the official 10.11.11 image with two files swapped in,
# both built from our private forks (branch torrent-search):
#   Jellyfin.Api.dll  - 1grzyb1/jellyfin, adds the /TorrentSearch endpoints
#   jellyfin-web      - 1grzyb1/jellyfin-web, adds the search on the home page
# The fork checkouts come in as the named build contexts "jellyfin" and "jellyfin-web"
# (additional_contexts in docker-compose.yml). Both must stay on 10.11.11, the same as the base image.
ARG JELLYFIN_VERSION=10.11.11

FROM mcr.microsoft.com/dotnet/sdk:9.0 AS server
WORKDIR /src
COPY --from=jellyfin . .
RUN find . -type d \( -name bin -o -name obj \) -prune -exec rm -rf {} + \
    && dotnet build Jellyfin.Api/Jellyfin.Api.csproj -c Release -o /out -v q

FROM node:20-bookworm AS web
WORKDIR /src
# only what the build needs - a local node_modules/dist must not end up in the context
COPY --from=jellyfin-web package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund --loglevel=error
COPY --from=jellyfin-web babel.config.js cssnano.config.js postcss.config.js tsconfig.json webpack.common.js webpack.prod.js ./
COPY --from=jellyfin-web scripts scripts
COPY --from=jellyfin-web src src
RUN npm run build:production

FROM jellyfin/jellyfin:${JELLYFIN_VERSION}
COPY --from=server /out/Jellyfin.Api.dll /out/Jellyfin.Api.xml /jellyfin/
RUN rm -rf /jellyfin/jellyfin-web
COPY --from=web /src/dist /jellyfin/jellyfin-web
