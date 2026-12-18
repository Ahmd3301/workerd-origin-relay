const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const relayUrl = process.env.RELAY_URL;

if (!token || !chatId || !relayUrl) throw new Error("Telegram notification secrets are missing");

const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    chat_id: chatId,
    text: `Workerd relay is ready (temporary link):\n${relayUrl}\n\nIt will stop automatically after the configured run time.`,
    disable_web_page_preview: true,
  }),
});

if (!response.ok) throw new Error("Telegram notification failed");
const result = await response.json();
if (!result.ok) throw new Error("Telegram notification failed");
console.log("Telegram notification sent");
