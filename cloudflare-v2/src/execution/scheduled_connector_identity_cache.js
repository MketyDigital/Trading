// Scoped to one dependency factory in a scheduled observation invocation.
// Never use this for dispatch, risk materialization or management preflight.
// Actual read endpoints must still prove exact identity for each snapshot.
export function createScheduledConnectorIdentityCache({load,clock=Date.now}={}) {
  if(typeof load!=='function')throw new TypeError('identity loader required');
  const entries=new Map();
  const keyFor=a=>JSON.stringify([
    a.workspace_id??a.workspaceId,a.id??a.accountId??a.account_id,
    a.account_id??a.brokerAccountId,a.server_name??a.serverName,a.environment,
    a.credential_ciphertext??a.credentialCiphertext
  ]);
  return function get(account) {
    const key=keyFor(account),now=Number(clock()),current=entries.get(key);
    if(current&&(current.pending||(Number.isFinite(now)&&now>=current.loadedAt&&now-current.loadedAt<5000)))return current.promise;
    const entry={pending:true,loadedAt:0,promise:null};
    entry.promise=Promise.resolve().then(()=>load(account)).then(value=>{
      entry.pending=false;entry.loadedAt=Number(clock());return value;
    },error=>{if(entries.get(key)===entry)entries.delete(key);throw error;});
    entries.set(key,entry);
    return entry.promise;
  };
}
