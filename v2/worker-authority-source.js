// Deployment-specific authenticated private registry, exact credential
// generation resolver, customer enrollment and provider quote/receipt
// contracts have not been provisioned. Do not infer them from legacy route
// JSON, provider environment secrets, metrics credentials or public requests.
// A reviewed deployment module may replace this explicit absence with a
// trusted loader implementing the contract in docs/v2-worker-bootstrap.md.
export const loadWorkerV2Authority = null;
