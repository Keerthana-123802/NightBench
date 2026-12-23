FROM node:22-alpine
COPY documentation-task.sh /usr/local/bin/nightbench-docfix-test
RUN chmod 0555 /usr/local/bin/nightbench-docfix-test
