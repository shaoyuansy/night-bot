import {constants} from 'node:fs'
import {lstat,open} from 'node:fs/promises'
import {createHash} from 'node:crypto'

const fail=()=>{throw Object.assign(new Error('BOUNDED_FILE_CHANGED'),{code:'BOUNDED_FILE_CHANGED'})}
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs

/** Read at most the checked snapshot size, never follow a replaced symlink.
 * Buffer mode allocates once; digest mode uses the same 64 KiB block for all bytes. */
async function read(path,size,{signal,digest=false}={}){
  signal?.throwIfAborted()
  const before=await lstat(path)
  if(!Number.isSafeInteger(size)||size<0||!before.isFile()||before.isSymbolicLink()||before.size!==size)fail()
  const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
    if(!same(before,await handle.stat()))fail()
    const bytes=Buffer.allocUnsafe(digest?Math.min(65536,size):size),hash=digest?createHash('sha256'):undefined
    let read=0
    while(read<size){
      signal?.throwIfAborted()
      const offset=digest?0:read
      const {bytesRead}=await handle.read(bytes,offset,Math.min(65536,size-read),read)
      if(!bytesRead)fail()
      if(hash)hash.update(bytes.subarray(0,bytesRead))
      read+=bytesRead
    }
    if(!same(before,await handle.stat())||!same(before,await lstat(path)))fail()
    signal?.throwIfAborted()
    return hash?hash.digest('hex'):bytes
  }finally{await handle.close()}
}
export const readBoundedRegularFile=(path,size,signal)=>read(path,size,{signal})
export const hashBoundedRegularFile=(path,size,signal)=>read(path,size,{signal,digest:true})

/** Stream an exact regular-file snapshot without allocating by file size. */
export async function* streamBoundedRegularFile(path,size,signal){
  signal?.throwIfAborted()
  const before=await lstat(path)
  if(!Number.isSafeInteger(size)||size<0||!before.isFile()||before.isSymbolicLink()||before.size!==size)fail()
  const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
    if(!same(before,await handle.stat()))fail()
    const block=Buffer.allocUnsafe(Math.min(65536,size))
    for(let read=0;read<size;){
      signal?.throwIfAborted()
      const {bytesRead}=await handle.read(block,0,Math.min(block.length,size-read),read)
      if(!bytesRead)fail()
      read+=bytesRead
      yield block.subarray(0,bytesRead)
    }
    if(!same(before,await handle.stat())||!same(before,await lstat(path)))fail()
    signal?.throwIfAborted()
  }finally{await handle.close()}
}
