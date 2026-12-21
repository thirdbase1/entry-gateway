// Workers shim for iconv-lite: body-parser/raw-body import it at module load
// (even though our Workers body parser never calls them). Only UTF-8 and
// latin1 are meaningful for JSON/text APIs; everything else is reported
// unsupported so raw-body throws its normal 415.
const utf8 = new TextDecoder("utf-8");
const latin1 = new TextDecoder("latin1");

function normalize(enc) {
  return String(enc || "utf-8").toLowerCase().replace(/[_-]/g, "");
}

export function encodingExists(enc) {
  const e = normalize(enc);
  return e === "utf8" || e === "utf" || e === "latin1" || e === "iso88591" || e === "ascii";
}

export function decode(buf, enc) {
  const e = normalize(enc);
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (e === "latin1" || e === "iso88591" || e === "ascii") return latin1.decode(bytes);
  return utf8.decode(bytes);
}

export function getDecoder(enc) {
  if (!encodingExists(enc)) throw new Error("Encoding not recognized: '" + enc + "'");
  return { write: () => {}, end: () => "" };
}

export function encode(str) {
  return new TextEncoder().encode(String(str));
}

export default { encodingExists, decode, getDecoder, encode };
