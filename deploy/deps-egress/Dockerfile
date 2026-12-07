# syntax=docker/dockerfile:1
# deps-egress: the allowlist proxy that is deps-sandbox's only way out.
# squid.conf is baked into the image instead of bind-mounted: Coolify does not keep repository files on the host
# for compose deployments, so a `./deploy/...` bind mount would get an empty directory as its source.
# Build context: deploy/deps-egress (see docker-compose.coolify.yml).
FROM ubuntu/squid:6.6-24.04_edge@sha256:8a3baed477e2c282ab8aa5edad442f69873246964f225c5c2ae8364b6610963c
COPY squid.conf /etc/squid/squid.conf
COPY docker-entrypoint.sh /usr/local/bin/deps-egress-entrypoint
RUN sed -i 's/\r$//' /usr/local/bin/deps-egress-entrypoint && chmod 0555 /usr/local/bin/deps-egress-entrypoint
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3128 && printf 'HEAD http://127.0.0.1/ HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n' >&3 && IFS= read -r status <&3 && case \"$status\" in *' 403 '*) exit 0;; *) exit 1;; esac"]
ENTRYPOINT ["/usr/local/bin/deps-egress-entrypoint"]
