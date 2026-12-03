import {mkdir,lstat,open,rename,unlink,readFile,rm,chmod,link} from 'node:fs/promises'
import {join,dirname,resolve,parse} from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'

export const failure=code=>Object.assign(new Error(code),{code})
export async function privateDirectory(path){
  path=resolve(path)
  const parent=dirname(path)
  if(parent!==path)await privateDirectoryParent(parent)
  await mkdir(path,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error})
  const info=await lstat(path);if(!info.isDirectory()||info.isSymbolicLink())throw failure('NIGHT_PATH_UNSAFE')
  if(process.platform!=='win32')await chmod(path,0o700)
  return path
}
async function privateDirectoryParent(path){
  try{const info=await lstat(path);if(!info.isDirectory()||info.isSymbolicLink())throw failure('NIGHT_PATH_UNSAFE')}
  catch(error){if(error.code!=='ENOENT')throw error;await privateDirectory(path)}
}
export async function readRegular(path){
  const info=await lstat(path).catch(error=>{if(error.code==='ENOENT')return;throw error})
  if(!info)return
  if(!info.isFile()||info.isSymbolicLink())throw failure('NIGHT_PATH_UNSAFE')
  const file=await open(path,'r')
  try{const actual=await file.stat();if(actual.ino!==info.ino||actual.dev!==info.dev)throw failure('NIGHT_PATH_CHANGED');return await file.readFile('utf8')}finally{await file.close()}
}
export async function atomicWrite(path,text){
  await privateDirectory(dirname(path))
  const prior=await lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error})
  if(prior&&(!prior.isFile()||prior.isSymbolicLink()))throw failure('NIGHT_PATH_UNSAFE')
  const temporary=join(dirname(path),'.write-'+randomUUID());let file,renamed=false
  try{
    file=await open(temporary,'wx',0o600);await file.writeFile(text);await file.sync();await file.close();file=undefined
    // Windows 共享占用可能短暂拒绝替换；始终保留旧文件，只重试同一原子提交。
    for(let attempt=0;;attempt++){
      try{await rename(temporary,path);break}
      catch(error){
        if(process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(error.code)||attempt>=5)throw error
        await delay(100*(attempt+1))
      }
    }
    renamed=true
    if(process.platform!=='win32'){const directory=await open(dirname(path),'r');try{await directory.sync()}finally{await directory.close()}}
  }catch(error){if(renamed)throw Object.assign(failure('NIGHT_WRITE_COMMIT_UNCERTAIN'),{cause:error,committed:true});throw error}
  finally{await file?.close();await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error})}
}
async function processIdentity(pid){
  if(process.platform!=='linux')return
  const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),stat=await readFile(`/proc/${pid}/stat`,'utf8')
  return boot+':'+stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]
}
async function alive(owner){
  if(!owner||!Number.isSafeInteger(owner.pid)||owner.pid<1||typeof owner.token!=='string')throw failure('NIGHT_LOCK_UNCERTAIN')
  try{process.kill(owner.pid,0)}catch(error){if(error.code==='ESRCH')return false;return true}
  if(owner.identity)try{return await processIdentity(owner.pid)===owner.identity}catch{return true}
  return true
}
// The final name never exists before the complete owner record is durable.
export const isLockStagingName=name=>/^\.write-lock-[0-9a-f-]{36}$/.test(name)
async function publishLockOwner(path,owner){
  const staged=join(dirname(path),'.write-lock-'+randomUUID())
  const file=await open(staged,'wx',0o600)
  try{
    try{await file.writeFile(owner);await file.sync()}finally{await file.close()}
    // link is exclusive (unlike rename); it also cannot overwrite a legacy directory.
    await link(staged,path)
  }finally{await unlink(staged).catch(()=>{})}
}
async function readLockOwner(path,atomicOwner){
  const info=await lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error})
  if(!info)return
  const legacy=info.isDirectory()
  if(info.isSymbolicLink()||!legacy&&!(atomicOwner&&info.isFile()))throw failure('NIGHT_PATH_UNSAFE')
  const text=await readRegular(legacy?join(path,'owner.json'):path).catch(error=>{if(!['ENOENT','NIGHT_PATH_CHANGED','ENOTDIR'].includes(error.code))throw error})
  if(!text)return {legacy}
  try{return {legacy,owner:JSON.parse(text)}}catch{throw failure('NIGHT_LOCK_UNCERTAIN')}
}
function removeLock(path,legacy){return legacy?rm(path,{recursive:true}):unlink(path)}
/** Cross-process lease; a live owner is never evicted by a timeout. */
export async function acquireLock(path,{timeoutMs=5000,onTiming,atomicOwner=false}={}){
  await privateDirectory(dirname(path));const until=Date.now()+timeoutMs,token=randomUUID()
  const ownerText=async()=>JSON.stringify({pid:process.pid,token,identity:await processIdentity(process.pid)})
  for(;;){
    try{
      const started=onTiming&&performance.now()
      try{
        if(atomicOwner)await publishLockOwner(path,await ownerText())
        else{
          await mkdir(path,{mode:0o700})
          try{await atomicWrite(join(path,'owner.json'),await ownerText())}
          catch(error){await rm(path,{recursive:true,force:true});throw error}
        }
      }finally{if(onTiming)onTiming('write',performance.now()-started)}
      let released=false
      return async()=>{
        if(released)return
        const current=await readLockOwner(path,atomicOwner)
        if(current?.owner?.token!==token)throw failure('NIGHT_LOCK_OWNERSHIP_LOST')
        await removeLock(path,current.legacy);released=true
      }
    }catch(error){
      if(error.code!=='EEXIST')throw error
      const started=onTiming&&performance.now()
      try{
        let current
        try{current=await readLockOwner(path,atomicOwner)}catch(error){
          // A legacy lock can be released and replaced by a file between stat and read.
          if(error.code!=='NIGHT_PATH_UNSAFE'||!atomicOwner)throw error
          const retry=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e})
          if(retry?.isSymbolicLink()||retry&&!retry.isFile()&&!retry.isDirectory())throw error
          current=await readLockOwner(path,atomicOwner)
        }
        if(!current)continue
        const {owner}=current
        if(owner&&!await alive(owner)){
          const guard=path+'.reap';let owned=false
          try{
            await mkdir(guard,{mode:0o700});owned=true
            const again=await readLockOwner(path,atomicOwner)
            if(again?.owner?.token===owner.token&&!await alive(again.owner)){await removeLock(path,again.legacy);continue}
          }catch(e){if(e.code!=='EEXIST')throw e}finally{if(owned)await rm(guard,{recursive:true})}
        }
        if(Date.now()>=until)throw failure(owner?'NIGHT_DATA_IN_USE':'NIGHT_LOCK_UNCERTAIN')
        await delay(15)
      }finally{if(onTiming)onTiming('retry',performance.now()-started)}
    }
  }
}
const transactionTails=new Map()
export async function withLocalFileQueue(path,work,onTiming){
  const key=resolve(path),previous=transactionTails.get(key),idle=Promise.withResolvers()
  transactionTails.set(key,idle.promise)
  const started=onTiming&&previous&&performance.now()
  try{
    await previous
    if(onTiming&&previous)onTiming('queue',performance.now()-started)
    return await work()
  }
  finally{idle.resolve();if(transactionTails.get(key)===idle.promise)transactionTails.delete(key)}
}
export function withLock(path,work,options){
  // 同一 Host 先排队，避免 Windows 并发事务争删租约目录。
  return withLocalFileQueue(path,async()=>{
    const release=await acquireLock(path,options)
    try{return await work()}finally{
      const started=options?.onTiming&&performance.now()
      try{await release()}finally{if(options?.onTiming)options.onTiming('release',performance.now()-started)}
    }
  },options?.onTiming)
}
