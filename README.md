# Workerd relay for the Flash bot

## Experimental HLS processing

The modules in `src/` provide playlist parsing, sliding windows, session
coordination, polling and an R2 object-storage adapter. They are wired into
the existing GitHub Actions run path: `scripts/relay-server.mjs` is the
process the workflow starts, serving the unchanged relay contract below and,
when the R2 secrets are set, the HLS engine over the same authenticated
channel:

```text
POST   /hls   { "u": "<master-playlist>", "o": "<origin>" }  -> 202 { masterUrl }
GET    /hls                                                    -> { status, masterUrl }
DELETE /hls                                                    -> { status: "stopped" }
```

All `/hls` calls need the same `x-relay-key` header and the same upstream /
origin allowlists as the relay. The engine fetches playlists and segments
with the stream's Origin/Referer, publishes them to R2, and one session runs
at a time (a new source replaces the old). Without the R2 secrets
(`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_PUBLIC_BASE`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`) the relay starts exactly as before and `/hls`
answers `503 hls_not_configured`.

Run the local tests with `npm ci` followed by `npm test`.
The **HLS development tests** workflow runs the same tests in GitHub Actions.
See [the experimental module guide](docs/hls.md) for interfaces and limitations.

This repository contains only a small relay Worker. It does not copy the Vplyr Worker or bot logic. GitHub Actions starts one `workerd` process and a Cloudflare Quick Tunnel; the bot sends each stream URL and its Origin to that running relay using the same request shape as the existing Vercel/Lambda relays:

```text
GET https://<temporary-tunnel>/?u=<encoded-stream-url>&o=<encoded-origin>
x-relay-key: <shared secret>
Range: bytes=...
```

The relay attaches `Origin` and `Referer` upstream, forwards range requests, and returns the upstream status and body. The Cloudflare bot remains responsible for playlist handling and viewer links.

## GitHub Actions settings

Keep this repository private. In **Settings → Secrets and variables → Actions**, set these repository secrets:

- `RELAY_SHARED_KEY`: random value of at least 32 characters. This must match the `GITHUB_RELAY_KEY` secret on the bot Worker.
- `BOT_CALLBACK_SECRET`: random value used to authenticate the Action's ready/stopped callback. This must match the `GITHUB_RELAY_CALLBACK_SECRET` secret on the bot Worker.

Add these repository variables:

- `ALLOWED_UPSTREAM_HOSTS` / `ALLOWED_ORIGIN_HOSTS`: legacy, no longer enforced. The key-authenticated relay accepts any public HTTPS host (private/loopback/metadata hosts stay blocked) and an empty Origin, so a newly added stream probes through GitHub without pre-listing its host.
- `BOT_CALLBACK_URL`: the bot Worker callback URL.

The Action does not receive a stream URL or Origin at startup. It accepts those per request from the bot, requires the shared relay key, and rejects non-public target hosts. The shared relay key is sent as `x-relay-key` by the bot and never appears in a URL or log.

## Start and stop

In the bot, open **Settings → GitHub → Create Action**. The bot dispatches the workflow through GitHub's `workflow_dispatch` API with no inputs. When `workerd` and `cloudflared` are ready, the Action calls the authenticated bot callback with the temporary tunnel URL. The bot stores that URL, notifies the administrator through Telegram, edits the post `@ManchesterCity_AR/4548`, and makes GitHub available in the relay menu for broadcasts that have an Origin. The bot must have permission to edit channel posts.

While a run is starting or active, the same menu shows **Stop Action**. The bot requests cancellation of the stored GitHub run ID. The workflow handles cancellation through its exit trap: it notifies the bot, stops `cloudflared` and `workerd`, removes the runtime config, and marks `current-url.txt` inactive. The bot clears the active relay URL when the stop callback arrives.

The workflow also writes the current tunnel URL to `current-url.txt` with a `[skip ci]` commit. `workerd` listens only on `127.0.0.1:8080`; `cloudflared` is the only public route. The job stops both processes after about five hours or when cancelled. The workflow caches the npm dependency and the versioned `cloudflared` binary.

## Bot Worker requirements

The deployed `stream` bot Worker has the GitHub menu, workflow dispatch, authenticated callback, and relay selection integration. It needs these secrets:

- `GITHUB_PAT`: fine-grained GitHub token limited to this repository with Actions read/write permission, used only to dispatch the workflow.
- `GITHUB_RELAY_KEY`: same value as `RELAY_SHARED_KEY` above.
- `GITHUB_RELAY_CALLBACK_SECRET`: same value as the Action secret above.

The bot callback URL is `https://stream.vplyr.workers.dev/internal/github-relay`. The integration is deployed in the bot Worker; this repository contains only the `workerd` relay and its GitHub Actions workflow, not the bot's full source.

## Cost and availability

GitHub-hosted Actions minutes and runner availability depend on the account plan. A five-hour run consumes roughly five hundred Linux minutes and can stop early if the account reaches its quota. The Quick Tunnel hostname changes each run and expires when the job ends.
