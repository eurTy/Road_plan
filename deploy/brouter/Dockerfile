FROM caddy:2.10.2-alpine AS proxy
FROM eclipse-temurin:17-jre-jammy

ARG RD5_TILES="E115_N20 E115_N25"
WORKDIR /opt/roadplan
RUN apt-get update && apt-get install -y --no-install-recommends curl unzip tini \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL --retry 3 -o /tmp/brouter.zip \
      https://github.com/abrensch/brouter/releases/download/v1.7.10/brouter-1.7.10.zip \
    && echo '023fec3ba997758e8cd7ab9e1bae52e962af3f00b57683e3de86b84ffad01532  /tmp/brouter.zip' | sha256sum -c - \
    && unzip -q /tmp/brouter.zip 'brouter-1.7.10/brouter-1.7.10-all.jar' 'brouter-1.7.10/profiles2/*' -d /tmp \
    && mv /tmp/brouter-1.7.10/brouter-1.7.10-all.jar brouter.jar \
    && mv /tmp/brouter-1.7.10/profiles2 profiles2 \
    && rm -rf /tmp/brouter.zip /tmp/brouter-1.7.10
RUN mkdir segments4 && test -n "$RD5_TILES" \
    && for tile in $RD5_TILES; do \
      case "$tile" in [EW]*_[NS]*) ;; *) exit 1 ;; esac; \
      curl -fsSL --retry 3 -o "segments4/$tile.rd5" "https://brouter.de/brouter/segments4/$tile.rd5" || exit 1; \
    done

COPY --from=proxy /usr/bin/caddy /usr/local/bin/caddy
COPY resources/profiles/cycling-distance.brf profiles2/cycling-distance.brf
COPY deploy/brouter/Caddyfile deploy/brouter/start.sh ./
RUN sed -i 's/\r$//' start.sh && chmod 755 start.sh && mkdir customprofiles \
    && chown 10001:10001 customprofiles
ENV XDG_CONFIG_HOME=/tmp/roadplan-config XDG_DATA_HOME=/tmp/roadplan-data
USER 10001:10001
EXPOSE 10000
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/roadplan/start.sh"]
