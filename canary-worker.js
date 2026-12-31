// Explicit isolated canary entry. The normal production worker is unchanged.
// Lazy trusted code import only after isolated configuration and bearer
// authorization, so disabled/invalid requests cannot start legacy services.
import {createProtectedCanaryEntry} from "./v2/protected-canary-entry.js";
export default createProtectedCanaryEntry(async()=> (await import("./worker.js")).default);
