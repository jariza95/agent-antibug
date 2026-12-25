#!/bin/sh
# Entrypoint of the decider service.
# With DECIDER_DEVICE=cuda it checks that an NVIDIA GPU is visible; if not, it exits with code 78
# (R19.2). With cpu it checks nothing.
set -eu

if [ "${DECIDER_DEVICE:-cpu}" = "cuda" ]; then
  if ! command -v nvidia-smi >/dev/null 2>&1 || ! nvidia-smi >/dev/null 2>&1; then
    cat >&2 <<'EOF'
ERROR: DECIDER_DEVICE=cuda requires an NVIDIA GPU and the NVIDIA Container Toolkit.
No GPU was detected inside the container (nvidia-smi failed).
Toolkit installation: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html
To run without a GPU, use COMPOSE_PROFILES=cpu, or point DECIDER_URL to a Decider on another machine.
EOF
    exit 78
  fi
fi

exec "$@"
