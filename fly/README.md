# Hosting on Fly

Runs the unmodified Worker under Miniflare on one Fly machine, with the database, sign-in store and nightly exports on the `data` volume. New files in `worker/migrations/` are applied at startup, before it serves requests. Fly snapshots the volume daily and keeps 5 days.

- Address: https://session-link.agentmade.ai (CNAME in Cloudflare, DNS only)
- App: `agentmade-session-link`, Fly organization `agentmade-inc`
- Test: `npm ci --prefix worker && npm ci --prefix fly && node fly/build.mjs && npm test --prefix fly`
- Deploy: merge to `main` (root README, "Deploy on merge"). By hand, from the repository root: `fly deploy --ha=false`

Never run a second machine: each would have its own database.

## Secrets

Secrets are encrypted with dotenvx in `.env.prod`, which is committed and copied into the image. The Fly app holds one secret, `DOTENV_PRIVATE_KEY_PROD`, and the server refuses to start if it cannot decrypt the file. The same key is in the untracked `.env.keys` beside `.env.prod`, only on machines given it. `GITHUB_CLIENT_ID` is public, so it is plain text there. Other settings that are not secret are in `fly.toml`.

- Add or change a secret (needs no key): `dotenvx set NAME value -f .env.prod`, commit, merge.
- A new setting name must also be listed in `runtime.mjs`.
- If the private key leaks, replace every secret in `.env.prod` at its source as well as the key. This repo is public, so old versions of the file stay readable.

## Routes

Miniflare is Cloudflare's local development runtime. `gateway.mjs` passes only the app's own routes, because Miniflare also serves debug routes. Add new Worker routes there; a test fails if one is missing.
