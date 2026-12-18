using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [(name = "relay", worker = .relayWorker)],
  sockets = [
    (name = "http", address = "127.0.0.1:8080", http = (), service = "relay"),
  ],
);

const relayWorker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "2026-12-16",
  bindings = [
    (name = "UPSTREAM_URL", text = "CONFIG_UPSTREAM_URL"),
    (name = "ORIGIN", text = "CONFIG_ORIGIN"),
    (name = "ACCESS_TOKEN", text = "CONFIG_ACCESS_TOKEN"),
    (name = "ALLOWED_UPSTREAM_HOSTS", text = "CONFIG_ALLOWED_UPSTREAM_HOSTS"),
  ],
);
