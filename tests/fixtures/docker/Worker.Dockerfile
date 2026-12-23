FROM node:22-alpine
RUN addgroup -S nightbench && adduser -S -G nightbench nightbench
COPY --chown=nightbench:nightbench worker-task.sh /usr/local/bin/nightbench-worker-test
RUN chmod 0555 /usr/local/bin/nightbench-worker-test
USER nightbench
