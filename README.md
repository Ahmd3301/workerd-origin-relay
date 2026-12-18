# Workerd origin relay

This repository runs a small Cloudflare `workerd` relay on a GitHub Actions runner and exposes it through a temporary Cloudflare Quick Tunnel. The relay forwards the configured stream request and the supplied `Origin` header. It is a standalone relay implementation; it does not copy the Vplyr Worker or bot code.

## Configure the private repository

Keep this repository private. In **Settings → Secrets and variables → Actions**, add these repository secrets:

- `TELEGRAM_BOT_TOKEN`: token for the bot that should send the notification.
- `TELEGRAM_CHAT_ID`: destination chat ID.

Add these repository variables with comma-separated hostnames you are authorized to relay:

- `ALLOWED_UPSTREAM_HOSTS`: permitted stream and segment hostnames.
- `ALLOWED_ORIGIN_HOSTS`: permitted hostnames for the Origin header.

The workflow validates HTTPS URLs against these exact host allowlists. It creates a one-run random access key, keeps the rendered `config.runtime.capnp` on the ephemeral runner, and deletes it during cleanup. The target URL and Origin are never printed by the workflow. Workflow dispatch inputs remain visible to repository collaborators, so grant repository access only to trusted people.

## Run it

Use **Actions → Workerd origin relay → Run workflow**. Supply `stream_url` and `origin`. The job starts `workerd` on localhost port `8080`, starts `cloudflared`, writes the temporary relay URL to `current-url.txt`, pushes it with `[skip ci]`, and sends the usable link to the configured Telegram chat. The job ends after about five hours or when cancelled. The shell cleanup stops both processes and removes the generated runtime configuration.

The public relay accepts only the URL configured for that run (plus playlist segments on hosts in `ALLOWED_UPSTREAM_HOSTS`) and requires the random `key` included in the Telegram link. It forwards `Range` and `If-Range` requests and rewrites HLS playlist references through the same authenticated relay. `current-url.txt` records the tunnel base only; the one-run key is sent only in the Telegram link.

## Trigger from a bot Worker

The bot can start this workflow with the GitHub Actions `workflow_dispatch` API:

```json
{
  "ref": "main",
  "inputs": {
    "stream_url": "https://stream.example.invalid/master.m3u8",
    "origin": "https://player.example.invalid"
  }
}
```

The bot's GitHub credential should be a fine-grained token limited to this private repository with **Actions: Read and write**. Store it as a Cloudflare Worker secret; do not place it in this repository or include it in a request body.

## Runtime notes

- `workerd` and `cloudflared` are cached by dependency lockfile and release version.
- GitHub-hosted runner availability and free-minute quotas depend on the account plan. A private Actions run is not guaranteed to remain online if the account reaches its usage limit.
- The Quick Tunnel URL is temporary and stops working when the job ends.
