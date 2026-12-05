ARG BASE=hauptling-worker
FROM ${BASE}
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends cmake ninja-build \
 && rm -rf /var/lib/apt/lists/*
