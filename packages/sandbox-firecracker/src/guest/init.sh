#!/bin/sh
# PID 1 of a Gustwork microVM: mounts the kernel filesystems, applies what the
# worker passed on the kernel command line, and keeps the guest agent running.
# The kernel configures eth0 and brings up lo itself (ip= boot argument).
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

mount -t proc proc /proc 2>/dev/null
mount -t sysfs sysfs /sys 2>/dev/null
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /dev/pts /dev/shm
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts 2>/dev/null
mount -t tmpfs -o mode=1777 tmpfs /dev/shm 2>/dev/null
mount -t tmpfs -o mode=755 tmpfs /run 2>/dev/null
[ -e /dev/fd ] || ln -s /proc/self/fd /dev/fd
[ -e /dev/stdin ] || ln -s /proc/self/fd/0 /dev/stdin
[ -e /dev/stdout ] || ln -s /proc/self/fd/1 /dev/stdout
[ -e /dev/stderr ] || ln -s /proc/self/fd/2 /dev/stderr
[ -e /dev/ptmx ] || ln -s pts/ptmx /dev/ptmx
chmod 1777 /tmp 2>/dev/null

echo gustwork-sandbox > /proc/sys/kernel/hostname
command -v ip >/dev/null 2>&1 && ip link set lo up 2>/dev/null
printf '127.0.0.1 localhost gustwork-sandbox\n::1 localhost\n' > /etc/hosts

port=7070
dns=
for word in $(cat /proc/cmdline); do
  case "$word" in
    gustwork.port=*) port=${word#gustwork.port=} ;;
    gustwork.dns=*) dns=${word#gustwork.dns=} ;;
  esac
done
# No name servers unless the worker runs with open egress: outside names must not resolve.
rm -f /etc/resolv.conf
: > /etc/resolv.conf
for server in $(echo "$dns" | tr ',' ' '); do echo "nameserver $server" >> /etc/resolv.conf; done

NODE=node
[ -f /gustwork/env ] && . /gustwork/env
cd /
# In the foreground: the shell then waits here, reaping orphans, and restarts the agent if it dies.
while :; do
  "$NODE" /gustwork/agent.cjs --port "$port" --config /gustwork/config.json
  echo "gustwork: guest agent exited ($?), restarting"
  sleep 1
done
