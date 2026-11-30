import {join,dirname,resolve,basename} from 'node:path'
import {lstat,mkdir,open,link,unlink,readdir} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {atomicWrite,readRegular,withLock,failure} from '../runtime/files.js'
import {localStamp,lastDueDay,shiftDay,validDay,dayCutoff} from './calendar.js'
import {renderWorkLog} from './evidence.js'

async function directory(path){
 const target=resolve(path),parent=dirname(target)
 if(parent!==target)await directory(parent)
 // Windows rejects mkdir on an existing drive root with EPERM. Inspect every
 // ancestor first, but still reject links and recheck a newly created directory.
 let stat=await lstat(target).catch(error=>{if(error.code!=='ENOENT')throw error})
 if(!stat){
  await mkdir(target,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error})
  stat=await lstat(target)
 }
 if(!stat.isDirectory()||stat.isSymbolicLink())throw failure('WORK_LOG_PATH_UNSAFE')
}
async function regular(path){
 let stat=await lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error})
 if(stat?.isFile()&&!stat.isSymbolicLink()&&stat.nlink===2&&/^\d{4}-\d{2}-\d{2}\.md$/.test(basename(path))){
  // Recover only this publisher's exact temporary link after a crash between
  // atomic publication and unlink. Unrelated hard links remain forbidden.
  const prefix='.write-'+basename(path)+'-'
  for(const name of await readdir(dirname(path)))if(name.startsWith(prefix)&&/^[0-9a-f-]{36}$/.test(name.slice(prefix.length))){
   const temp=join(dirname(path),name),candidate=await lstat(temp)
   if(candidate.isFile()&&!candidate.isSymbolicLink()&&candidate.ino===stat.ino&&candidate.dev===stat.dev){await unlink(temp);stat=await lstat(path);break}
  }
 }
 if(stat&&(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1))throw failure('WORK_LOG_PATH_UNSAFE');return stat
}
/** Publish atomically without replacing even a concurrently created user file. */
async function publish(path,text,isClosed=()=>false){
 await directory(dirname(path));if(await regular(path))return false
 const temporary=join(dirname(path),'.write-'+basename(path)+'-'+randomUUID());let file
 try{
  file=await open(temporary,'wx',0o600);await file.writeFile(text);await file.sync();await file.close();file=undefined
  if(isClosed())throw failure('WORK_LOG_CLOSED')
  try{await link(temporary,path)}catch(error){if(error.code!=='EEXIST')throw error;await regular(path);return false}
  await unlink(temporary)
  if(process.platform!=='win32'){const folder=await open(dirname(path),'r');try{await folder.sync()}finally{await folder.close()}}
  return true
 }finally{await file?.close();await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error})}
}
export class DailyWorkLog {
 constructor({paths,config,collect,curate,secrets=async()=>[],clock=Date.now,onError=()=>{},intervalMs=30000}){
  Object.assign(this,{paths,config,collect,curate,secrets,clock,onError,intervalMs});this.closed=false;this.timer=undefined;this.running=undefined;this.curating=undefined;this.lastError=null;this.lastCurationError=null
  this.output=paths.workLogs??join(paths.data??paths.state,'work-logs');this.stateRoot=join(paths.state,'work-log')
 }
 async start(){
  if(this.closed)return
  if(!this.config.enabled){
   const disable=(name,lock,invalid,{preserve=false}={})=>this.checkpoint(name,lock,invalid,async(state,save)=>{
    await save({...preserve?state:{},version:1,nextDay:localStamp(this.clock(),this.config.timezone).day,disabled:true})
   })
   this.running=disable('scheduler.json','.lock','WORK_LOG_CHECKPOINT_INVALID')
    .catch(error=>this.reportError('lastError',error)).finally(()=>{this.running=undefined})
   if(this.curate)this.curating=disable('curation.json','.curation-lock','WORK_LOG_CURATION_CHECKPOINT_INVALID',{preserve:true})
    .catch(error=>this.reportError('lastCurationError',error)).finally(()=>{this.curating=undefined})
   await Promise.all([this.running,this.curating]);return
  }
  this.arm();await this.tick()
 }
 arm(){
  if(this.closed||!this.config.enabled||this.timer)return
  this.timer=setTimeout(()=>{this.timer=undefined;void this.tick();this.arm()},this.intervalMs)
  this.timer.unref?.()
 }
 reportError(field,error){
  this[field]=error.code??(field==='lastError'?'WORK_LOG_FAILED':'WORK_LOG_CURATION_FAILED')
  try{this.onError(this[field])}catch{}
 }
 tick(){
  if(this.closed||!this.config.enabled)return Promise.resolve([])
  void this.tickCuration()
  if(this.running)return this.running
  this.running=this.drive().then(result=>{this.lastError=null;return result},error=>{this.reportError('lastError',error);return []}).finally(()=>{this.running=undefined})
  return this.running
 }
 async checkpoint(name,lock,invalid,run){
  await directory(this.stateRoot)
  return withLock(join(this.stateRoot,lock),async()=>{
   if(this.closed)return
   const file=join(this.stateRoot,name)
   await regular(file)
   const raw=await readRegular(file)
   let state
   try{state=raw===undefined?undefined:JSON.parse(raw)}catch{throw failure(invalid)}
   if(raw!==undefined&&(state?.version!==1||!validDay(state.nextDay)))throw failure(invalid)
   return run(state,value=>atomicWrite(file,JSON.stringify(value)+'\n'))
  })
 }
 async drive(){
  return (await this.checkpoint('scheduler.json','.lock','WORK_LOG_CHECKPOINT_INVALID',async(prior,save)=>{
   const now=this.clock(),today=localStamp(now,this.config.timezone).day,due=lastDueDay(now,this.config)
   let state=prior
   if(!state||state.disabled){state={version:1,nextDay:today};await save(state)}
   const results=[]
   for(let count=0;state.nextDay<=due&&count<31&&!this.closed;count++){
    const day=state.nextDay,cutoff=dayCutoff(now,day,this.config.timezone),path=join(this.output,day.slice(0,4),day.slice(5,7),day+'.md')
    await directory(dirname(path))
    let status='existing'
    if(!await regular(path)){
     const evidence=await this.collect({day,timezone:this.config.timezone,cutoff,observedAt:now})
     if(this.closed)break
     if(evidence.active){const values=await this.secrets();if(this.closed)break;status=await publish(path,renderWorkLog({day,timezone:this.config.timezone,cutoff,evidence,secrets:values}),()=>this.closed)?'written':'existing'}else status='empty'
    }
    // Publication precedes the checkpoint. After a crash, an existing date file
    // is preserved and acknowledged, never regenerated or appended twice.
    state={version:1,nextDay:shiftDay(day),lastDay:day,lastStatus:status,timezone:this.config.timezone,processedAt:new Date(now).toISOString()}
    await save(state);results.push({day,status,...status!=='empty'?{path}:{}})
   }
   return results
  }))??[]
 }
 tickCuration(){
  if(this.closed||!this.config.enabled||!this.curate)return
  if(this.curating)return this.curating
  this.curating=this.driveCuration().then(()=>{this.lastCurationError=null},
   error=>this.reportError('lastCurationError',error)).finally(()=>{this.curating=undefined})
  return this.curating
 }
 async driveCuration(){
  await this.checkpoint('curation.json','.curation-lock','WORK_LOG_CURATION_CHECKPOINT_INVALID',async(prior,save)=>{
   const now=this.clock(),timezone=this.config.timezone,due=lastDueDay(now,this.config)
   const today=localStamp(now,timezone).day
   let state=prior
   if(!state||state.disabled){
    const {disabled:_,...retained}=state??{}
    // Pause does not forget exact pending completions or an unfinished
    // window. New windows start on the day automation is enabled again.
    state={...retained,version:1,nextDay:today,firstReviewDay:today,...prior?.disabled?{resumeAfter:now}:{},
     ...retained.occurrence?{occurrence:{...retained.occurrence,firstReviewDay:retained.occurrence.firstReviewDay??retained.firstReviewDay}}:{}}
    await save(state)
   }
   const validCutoff=value=>Number.isSafeInteger(value)&&value>=0
   const validPending=items=>Array.isArray(items)&&items.every(item=>typeof item?.taskId==='string'&&item.taskId&&typeof item.commandId==='string'&&item.commandId
    &&(item.day===undefined||validDay(item.day)&&typeof item.timezone==='string'&&validCutoff(item.cutoff)))
   if(!validDay(state.firstReviewDay)||state.resumeAfter!==undefined&&!validCutoff(state.resumeAfter)
     ||state.cutoff!==undefined&&(!validCutoff(state.cutoff)||!validDay(state.lastDay))
     ||state.pendingTasks!==undefined&&(!validPending(state.pendingTasks)||state.pendingTasks.length&&!validCutoff(state.cutoff))
     ||state.occurrence!==undefined&&(!validDay(state.occurrence?.day)||!validCutoff(state.occurrence?.cutoff)||typeof state.occurrence?.timezone!=='string'
       ||state.occurrence.firstReviewDay!==undefined&&!validDay(state.occurrence.firstReviewDay)
       ||state.occurrence.resumeAfter!==undefined&&!validCutoff(state.occurrence.resumeAfter)))
    throw failure('WORK_LOG_CURATION_CHECKPOINT_INVALID')
   let occurrence=state.occurrence
   if(!occurrence&&state.nextDay<=due){
    occurrence={day:state.nextDay,cutoff:dayCutoff(now,state.nextDay,timezone),timezone,firstReviewDay:state.firstReviewDay,resumeAfter:state.resumeAfter}
    state={...state,occurrence};await save(state)
   }
   if(this.closed||!occurrence&&!state.pendingTasks?.length)return
   // The diary has its own lock and checkpoint. A failed review can neither
   // delay a later diary nor advance this window.
   const after=occurrence?occurrence.resumeAfter:state.cutoff
   const pendingTasks=await this.curate({day:occurrence?.day??state.lastDay,timezone:occurrence?.timezone??timezone,
    cutoff:occurrence?.cutoff??state.cutoff,after,firstReviewDay:occurrence?.firstReviewDay??state.firstReviewDay,
    pendingTasks:state.pendingTasks??[],maintain:!!occurrence})
   if(this.closed)return
   if(pendingTasks!==undefined&&!validPending(pendingTasks))throw failure('WORK_LOG_CURATION_RESULT_INVALID')
   const {occurrence:_,...committed}=state
   const nextDay=occurrence&&shiftDay(occurrence.day)
   await save({...committed,...occurrence?{nextDay:nextDay>state.nextDay?nextDay:state.nextDay,lastDay:occurrence.day,cutoff:occurrence.cutoff}:{},
    pendingTasks:pendingTasks??[]})
  })
 }
 async close(){this.closed=true;clearTimeout(this.timer);this.timer=undefined;await Promise.all([this.running,this.curating])}
}
