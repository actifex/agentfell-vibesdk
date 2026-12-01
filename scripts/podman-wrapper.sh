#!/bin/sh
# Wrapper for podman that strips flags unsupported by podman but passed by wrangler.
args=""
for arg in "$@"; do
  case "$arg" in
    --provenance*) ;;
    *) args="$args $arg" ;;
  esac
done
exec /opt/homebrew/bin/podman $args
