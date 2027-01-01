// Dormant pure helper. Only a future private, authenticated server caller
// may supply these values. It neither authenticates an operation nor
// establishes route, budget, retry, or provider authority. Never use the
// publication commitment key or an inference/provider credential here.
import { createHmac } from "node:crypto";
const token = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const operation = value => typeof value === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(value);
const revision = value => Number.isSafeInteger(value) && value > 0;
const fields = ["scope", "operationId", "publicationRevision", "bindingRevision", "snapshotId"];
// Exact injected deriver identity only; no key or seed exposure and no
// claim that an independently provisioned real routing key exists.
const DERIVER_AUTHORITIES = new WeakMap();
export function matchesRoutingSeedAuthority(deriver, authorityId) {
  return token(authorityId) && DERIVER_AUTHORITIES.get(deriver) === authorityId;
}

function ownTuple(input, names) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).length !== names.length) return null;
  const descriptors = names.map(name => Object.getOwnPropertyDescriptor(input, name));
  return descriptors.every(d => d && Object.hasOwn(d, "value")) ?
    Object.fromEntries(names.map((name, i) => [name, descriptors[i].value])) : null;
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const intrinsic = name => Object.getOwnPropertyDescriptor(typedArrayPrototype, name).get;
function copyExactKey(value) {
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) return null;
    if (intrinsic("length").call(value) !== 32 || intrinsic("byteLength").call(value) !== 32) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 32 || keys.some((k, i) => k !== String(i))) return null;
    const backing = intrinsic("buffer").call(value);
    // Shared backing permits concurrent mutation during capture. Do not
    // accept it, resizable buffers, proxies, subclasses or custom fields.
    if (Object.getPrototypeOf(backing) !== ArrayBuffer.prototype ||
        Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get.call(backing) === true) return null;
    const offset = intrinsic("byteOffset").call(value);
    const copy = Buffer.from(new Uint8Array(backing, offset, 32));
    return intrinsic("byteLength").call(copy) === 32 ? copy : null;
  } catch { return null; }
}

/** Inject a dedicated independent 256-bit routing key, scoped to one
 * publication authority. This helper cannot attest key provenance/entropy;
 * actual provisioning, key rotation, and trusted caller integration need
 * separate review. Seed is internal only, never a public API response. */
export function createDormantRoutingSeedDeriver(config) {
  const exact = ownTuple(config, ["routingKey", "authorityId"]);
  const key = exact && copyExactKey(exact.routingKey);
  if (!key || !token(exact.authorityId)) throw Error("invalid_routing_seed_configuration");
  const authority = exact.authorityId;
  const deriver = Object.freeze({
    derive(input) {
      const value = ownTuple(input, fields);
      if (!value || !token(value.scope) || !operation(value.operationId) ||
          !revision(value.publicationRevision) || !revision(value.bindingRevision) ||
          !token(value.snapshotId)) return null;
      // Canonical fixed-position domain and arguments. Distinct from
      // publication HMAC, provider receipt and logical operation digests.
      return createHmac("sha256", key).update(JSON.stringify([
        "entry-gateway-v2-advisory-routing-seed-v1",
        authority, value.scope, value.operationId, value.publicationRevision,
        value.bindingRevision, value.snapshotId,
      ])).digest("hex");
    },
  });
  DERIVER_AUTHORITIES.set(deriver, authority);
  return deriver;
}
