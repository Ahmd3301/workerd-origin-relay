const callbackUrl = process.env.BOT_CALLBACK_URL;
const callbackSecret = process.env.BOT_CALLBACK_SECRET;
const status = process.env.RELAY_STATUS;
const relayUrl = process.env.RELAY_URL || "";

if (!callbackUrl || !callbackSecret || !["ready", "stopped"].includes(status)) {
  throw new Error("Bot callback configuration is missing");
}

const response = await fetch(callbackUrl, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-github-relay-secret": callbackSecret,
  },
  body: JSON.stringify({
    status,
    url: relayUrl,
    run_id: process.env.GITHUB_RUN_ID,
    reason: process.env.RELAY_REASON || "",
  }),
});

if (!response.ok) throw new Error(`Bot callback failed: HTTP ${response.status}`);
console.log(`Bot callback sent: ${status}`);
