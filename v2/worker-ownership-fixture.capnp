using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "fixture", worker = (
      modules = [
        (name = "v2/worker-ownership-fixture.mjs", esModule = embed "worker-ownership-fixture.mjs"),
        (name = "v2/weighted-admission.js", esModule = embed "weighted-admission.js"),
        (name = "v2/ingress-ownership.js", esModule = embed "ingress-ownership.js"),
        (name = "v2/local-ingress-adapter.js", esModule = embed "local-ingress-adapter.js"),
        (name = "v2/cleanup-registration.js", esModule = embed "cleanup-registration.js"),
        (name = "v2/native-response.js", esModule = embed "native-response.js"),
        (name = "v2/sse-settlement-fence.js", esModule = embed "sse-settlement-fence.js"),
        (name = "stream-outcome.js", esModule = embed "../stream-outcome.js"),
        (name = "sse-line-decoder.js", esModule = embed "../sse-line-decoder.js"),
        (name = "nonstream-outcome.js", esModule = embed "../nonstream-outcome.js"),
        (name = "upstream-abort.js", esModule = embed "../upstream-abort.js")
      ],
      compatibilityDate = "2026-12-07",
      compatibilityFlags = ["nodejs_compat"],
      globalOutbound = "deny"
    )),
    (name = "deny", worker = (
      modules = [(name = "deny.mjs", esModule = "export default {fetch(){return new Response('blocked',{status:403})}}")],
      compatibilityDate = "2026-12-07"
    ))
  ],
  sockets = [(name = "probe", address = "127.0.0.1:0", http = (), service = "fixture")]
);
