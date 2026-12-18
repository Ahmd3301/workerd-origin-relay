import { randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";

function requireHttpsUrl(value, name, originOnly = false) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL`);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(`${name} must use HTTPS and cannot contain credentials`);
  }
  if (originOnly && (url.pathname !== "/" || url.search || url.hash)) {
    throw new Error("ORIGIN must contain only scheme and host");
  }
  return url;
}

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

const stream = requireHttpsUrl(process.env.STREAM_URL, "STREAM_URL");
const origin = requireHttpsUrl(process.env.ORIGIN, "ORIGIN", true);
const upstreamHosts = hostList(process.env.ALLOWED_UPSTREAM_HOSTS, "ALLOWED_UPSTREAM_HOSTS");
const originHosts = hostList(process.env.ALLOWED_ORIGIN_HOSTS, "ALLOWED_ORIGIN_HOSTS");

if (!upstreamHosts.includes(stream.hostname.toLowerCase())) {
  throw new Error("STREAM_URL host is not in ALLOWED_UPSTREAM_HOSTS");
}
if (!originHosts.includes(origin.hostname.toLowerCase())) {
  throw new Error("ORIGIN host is not in ALLOWED_ORIGIN_HOSTS");
}

const accessToken = randomBytes(32).toString("base64url");
const template = await readFile("config.capnp", "utf8");
const replacements = new Map([
  ['"CONFIG_UPSTREAM_URL"', JSON.stringify(stream.href)],
  ['"CONFIG_ORIGIN"', JSON.stringify(origin.origin)],
  ['"CONFIG_ACCESS_TOKEN"', JSON.stringify(accessToken)],
  ['"CONFIG_ALLOWED_UPSTREAM_HOSTS"', JSON.stringify(upstreamHosts.join(","))],
]);

let config = template;
for (const [placeholder, value] of replacements) {
  if (!config.includes(placeholder)) throw new Error("workerd config template is incomplete");
  config = config.replace(placeholder, value);
}

await writeFile("config.runtime.capnp", config, { mode: 0o600 });
await writeFile(".runtime-access-token", accessToken, { mode: 0o600 });
await chmod("config.runtime.capnp", 0o600);
console.log("Temporary workerd configuration created");
