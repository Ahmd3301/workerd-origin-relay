import { chmod, readFile, writeFile } from "node:fs/promises";

function hostList(value, name) {
  const hosts = (value || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (!hosts.length || hosts.some((host) => !/^(?:[a-z0-9-]+\.)*[a-z0-9-]+$/.test(host))) {
    throw new Error(`${name} must list one or more hostnames`);
  }
  return [...new Set(hosts)];
}

const relayKey = process.env.RELAY_SHARED_KEY;
if (!relayKey || relayKey.length < 32) throw new Error("RELAY_SHARED_KEY must be at least 32 characters");

const upstreamHosts = hostList(process.env.ALLOWED_UPSTREAM_HOSTS, "ALLOWED_UPSTREAM_HOSTS");
const originHosts = hostList(process.env.ALLOWED_ORIGIN_HOSTS, "ALLOWED_ORIGIN_HOSTS");
const template = await readFile("config.capnp", "utf8");
const replacements = new Map([
  ['"CONFIG_RELAY_KEY"', JSON.stringify(relayKey)],
  ['"CONFIG_ALLOWED_UPSTREAM_HOSTS"', JSON.stringify(upstreamHosts.join(","))],
  ['"CONFIG_ALLOWED_ORIGIN_HOSTS"', JSON.stringify(originHosts.join(","))],
]);

let config = template;
for (const [placeholder, value] of replacements) {
  if (!config.includes(placeholder)) throw new Error("workerd config template is incomplete");
  config = config.replace(placeholder, value);
}

await writeFile("config.runtime.capnp", config, { mode: 0o600 });
await chmod("config.runtime.capnp", 0o600);
console.log("Temporary workerd configuration created");
