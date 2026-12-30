#!/bin/sh
# Blood's compiler, in qemu when this processor is older than the one it was built for.
real=/home/build/.blood/bin/blood
if grep -qw avx2 /proc/cpuinfo && grep -qw bmi2 /proc/cpuinfo; then exec "$real" "$@"; fi
exec qemu-x86_64 -cpu max "$real" "$@"
