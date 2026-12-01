import {constants, lstatSync, openSync, closeSync, fstatSync, readSync, realpathSync} from 'node:fs'
import {dirname, relative} from 'node:path'

export const SHARED_FILE_CHUNK_BYTES = 1024 * 1024
export const LEGACY_INLINE_FILE_BYTES = 200 * 1024 * 1024
const invalid = () => Object.assign(new Error('SHARED_FILE_INVALID'), {code:'SHARED_FILE_INVALID'})
const same = (a,b) => a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs

// Never accept a network-supplied path. Called with an authenticated task-work
// path or a private server-owned upload spool; recheck identity at both ends.
export function sharedFileInput(path, signal, expected) {
 const directory=dirname(path), before=lstatSync(path)
 const scope=()=>{if(relative(directory,realpathSync(directory))!=='')throw invalid()}
 scope()
 if(!before.isFile()||before.isSymbolicLink()||!Number.isSafeInteger(before.size))throw invalid()
 if(expected&&!same(expected,before))throw invalid()
 const snapshot={dev:before.dev,ino:before.ino,size:before.size,mtimeMs:before.mtimeMs,ctimeMs:before.ctimeMs}
 return {path,snapshot,signal,size:before.size,*chunks(){
  signal?.throwIfAborted()
  scope()
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
   if(!same(before,fstatSync(fd)))throw invalid()
   const buffer=Buffer.allocUnsafe(Math.min(SHARED_FILE_CHUNK_BYTES,before.size))
   let offset=0
   while(offset<before.size){
    signal?.throwIfAborted()
    const size=readSync(fd,buffer,0,Math.min(buffer.length,before.size-offset),offset)
    if(!size)throw invalid()
    offset+=size;yield buffer.subarray(0,size)
   }
   scope()
   if(!same(before,fstatSync(fd))||!same(before,lstatSync(path)))throw invalid()
  }finally{closeSync(fd)}
 }}
}
