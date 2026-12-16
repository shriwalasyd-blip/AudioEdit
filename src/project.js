// One local project per site path. Replacing the source and the edit list
// happens atomically, so an interrupted replacement leaves the last save usable.
let database;
const name='audioedit:'+new URL('.',location.href).pathname;
export async function projectStore() {
  if(database)return database;
  const db=await new Promise((resolve,reject)=>{
    const req=indexedDB.open(name,1);
    req.onupgradeneeded=()=>req.result.createObjectStore('current');
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>resolve(req.result);
  });
  function transact(mode,run) {
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('current',mode);
      const store=tx.objectStore('current');
      let result;
      tx.oncomplete=()=>resolve(result?.());
      tx.onabort=()=>reject(tx.error||Error('Project changed in another tab. Reload to see the latest save.'));
      try { result=run(store,tx); } catch(error){tx.abort();reject(error);}
    });
  }
  // Check the project version inside each write transaction. A stale tab
  // cannot overwrite a newly imported project or resurrect a cleared one.
  let version;
  function write(change) {
    const expected=version;
    const next=crypto.randomUUID();
    version=next;
    return transact('readwrite',(s,tx)=>{
      const read=s.get('version');
      read.onsuccess=()=>{
        if(read.result!==expected){tx.abort();return;}
        try {change(s);s.put(next,'version');}catch{tx.abort();}
      };
    }).catch(error=>{if(version===next)version=expected;throw error;});
  }
  database={
    load:()=>transact('readonly',s=>{
      const audio=s.get('audio'), edits=s.get('edits'), view=s.get('view'), rev=s.get('version');
      return ()=>{version=rev.result;return audio.result && {audio:audio.result,edits:edits.result,view:view.result};};
    }),
    replace:(audio,edits,view)=>write(s=>{s.clear();s.put(audio,'audio');s.put(edits,'edits');s.put(view,'view');}),
    save:(edits,view)=>write(s=>{if(edits)s.put(edits,'edits');s.put(view,'view');}),
    clear:()=>write(s=>s.clear())
  };
  db.onversionchange=()=>db.close();
  return database;
}
