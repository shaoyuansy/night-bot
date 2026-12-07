import {createHash} from 'node:crypto'
import {constants,closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'

const byteLimit=1024*1024
const escapes=path=>path==='..'||path.startsWith('..'+sep)||isAbsolute(path)

// Only read a small regular file inside the prerequisite's own work tree.
// No direct operation can admit a new artifact not named by its immutable receipt.
export function verifyDependencyArtifact(workspaceRoot,taskId,path){
  if(!/^[A-Za-z0-9_-]+$/.test(taskId)||!isAbsolute(path))return
  const root=resolve(workspaceRoot),work=join(root,'tasks',taskId,'work'),full=resolve(path)
  if(!relative(work,full)||escapes(relative(work,full)))return
  let fd
  try{
    const canonicalRoot=realpathSync(root)
    const relativeFile=relative(root,full)
    const expected=join(canonicalRoot,relativeFile)
    if(realpathSync(full)!==expected)return
    const original=lstatSync(full)
    if(!original.isFile()||original.nlink!==1||original.size<1||original.size>byteLimit)return
    // Where supplied by Node/OS, refuse a newly swapped final symlink and
    // avoid blocking if a non-regular FIFO replaced the observed regular file.
    const flags=constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0)
    fd=openSync(full,flags)
    const opened=fstatSync(fd)
    if(!opened.isFile()||opened.nlink!==1||opened.dev!==original.dev||opened.ino!==original.ino||opened.size!==original.size||realpathSync(full)!==expected)return
    const bytes=Buffer.alloc(opened.size)
    let offset=0
    while(offset<bytes.length){
      const count=readSync(fd,bytes,offset,bytes.length-offset,offset)
      if(!count)return
      offset+=count
    }
    const end=fstatSync(fd)
    if(end.size!==opened.size||end.mtimeMs!==opened.mtimeMs||end.ctimeMs!==opened.ctimeMs)return
    return createHash('sha256').update(bytes).digest('hex')
  }catch{return}
  finally{if(fd!==undefined)closeSync(fd)}
}
