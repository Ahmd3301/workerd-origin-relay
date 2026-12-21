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
    (name = "RELAY_KEY", text = "CONFIG_RELAY_KEY"),
    (name = "ALLOWED_UPSTREAM_HOSTS", text = "CONFIG_ALLOWED_UPSTREAM_HOSTS"),
    (name = "ALLOWED_ORIGIN_HOSTS", text = "CONFIG_ALLOWED_ORIGIN_HOSTS"),
  ],
);
