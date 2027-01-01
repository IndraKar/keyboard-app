# Keyvoria API. Small on purpose: the only runtime dependency is `pg`.
#
# BUILT FROM THE REPOSITORY ROOT, not from server/. Every path below is
# therefore prefixed with `server/`.
#
# This is deliberate. Docker resolves COPY against the build context, and the
# context is a setting on the host — a field that is easy to miss, is named
# differently in different places, and interacts with a separate "root
# directory" field. Getting it wrong produces `"/src": not found`, which does
# not obviously point at a checkbox three screens back. Building from the root
# is what every host does by DEFAULT, so this version works when those fields
# are left alone.
#
#   docker build -t keyvoria-api -f server/Dockerfile .
#
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Manifests first, so a code change does not reinstall dependencies.
COPY server/package.json server/package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server/src ./src

# The app page, served from this origin. A browser only lets a page call the
# origin it was served from, so shipping it with the API is what makes the
# app's own requests possible at all.
COPY prototype/keyvoria-playable.html ./public/keyvoria.html

# The song library's notes, served at /library.json. Kept out of the page so
# that visitors who never open the library never download a quarter of a
# megabyte of Beethoven.
COPY prototype/library.json ./public/library.json

# The privacy policy. Google will not publish an OAuth app without a reachable
# policy URL, so this ships with the server that serves it.
COPY prototype/privacy.html ./public/privacy.html

# Run as a non-root user: a process that never needs to write to disk should not
# be able to.
USER node

EXPOSE 8787
# Hosts send SIGTERM. Node must receive it directly to drain in-flight requests,
# which is why there is no shell wrapper here.
CMD ["node", "src/http/server.js"]
