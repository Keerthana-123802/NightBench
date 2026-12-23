FROM node:22-alpine
RUN addgroup -S nightbench && adduser -S -G nightbench nightbench
COPY --chown=nightbench:nightbench documentation-task.sh /usr/local/bin/nightbench-docfix-test
RUN chmod 0555 /usr/local/bin/nightbench-docfix-test
USER nightbench
