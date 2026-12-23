FROM node:22-alpine
COPY worker-task.sh /usr/local/bin/nightbench-worker-test
RUN chmod 0555 /usr/local/bin/nightbench-worker-test
