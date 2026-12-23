#!/bin/sh
set -eu
if [ "$#" -lt 4 ] || [ "$1" != "--prompt" ] || [ "$3" != "--timeout" ]; then
  exit 64
fi
case "$2" in
  *docker-e2e-failure*) exit 23 ;;
esac
if [ "${NIGHTBENCH_TEST_SECRET+x}" = "x" ]; then secret=present; else secret=absent; fi
if [ -e /sys/class/net/eth0 ]; then network=interface-present; else network=loopback-only; fi
if [ -r /sys/fs/cgroup/memory.max ]; then
  memory=$(cat /sys/fs/cgroup/memory.max)
else
  memory=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo unknown)
fi
if [ -r /sys/fs/cgroup/cpu.max ]; then
  cpu=$(cat /sys/fs/cgroup/cpu.max)
else
  quota=$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us 2>/dev/null || echo unknown)
  period=$(cat /sys/fs/cgroup/cpu/cpu.cfs_period_us 2>/dev/null || echo unknown)
  cpu="$quota $period"
fi
mkdir -p src
printf 'export const evidence = { secret: "%s", network: "%s", memory: "%s", cpu: "%s" };\n' \
  "$secret" "$network" "$memory" "$cpu" > src/feature.js
