#!/bin/sh
# pandacode-preview: http://127.0.0.1:3180
exec corepack pnpm --filter @storytime/web dev --hostname 127.0.0.1 --port 3180
