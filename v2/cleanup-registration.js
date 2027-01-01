// Ownership registration is a synchronous, void contract. A returned
// thenable is not an accepted owner: drain its rejection without waiting
// (it may itself be waiting on the not-yet-started work).
export function registerCleanupWork(cleanup,work){
  const registration=cleanup?.track(work);
  if(registration!==undefined){
    void Promise.resolve(registration).catch(()=>{});
    throw Error("cleanup_registration_unconfirmed");
  }
}
