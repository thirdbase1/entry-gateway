// Explicit test-only entry, delegates existing local-server policy checks.
if(process.env.NODE_ENV!=="test"||process.env.VERCEL!=="1"||process.env.RUNTIME==="cloudflare")throw Error("local Node fixture only");
process.env.GATEWAY_V2_LOCAL_INGRESS_OWNERSHIP="1";
const {default:app}=await import("./local-server.js");
const {localIngressSnapshot}=await import("../server.js?entry-gateway-v2-registry");
export {localIngressSnapshot};
export default app;
