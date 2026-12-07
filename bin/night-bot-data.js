#!/usr/bin/env node
import {loadConfig} from '../src/config.js'
import {pathInventory,runtimePaths} from '../src/runtime/paths.js'
import {backupData,restoreData} from '../src/runtime/backup.js'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {memoryScope} from '../src/memory/scope.js'
const [file,command='paths',destination,...options]=process.argv.slice(2)
try{
  const usage='Usage: night-bot-data CONFIG paths | backup DEST [--include-secrets] | restore BACKUP | memory-body-time TOPIC KEY REVISION [--apply DIGEST] | memory-body-time-batch TOPIC KEY:REVISION [...] [--apply DIGEST]'
  if(!file)throw new Error(usage)
  if(['memory-body-time','memory-body-time-batch'].includes(command)){
    if(!destination)throw new Error(usage)
    const apply=options.indexOf('--apply'),positional=apply===-1?options:options.slice(0,apply),digest=apply===-1?undefined:options[apply+1]
    if(apply!==-1&&(!digest||apply+2!==options.length))throw new Error(usage)
    const config=await loadConfig(file),store=new MarkdownMemoryStore(runtimePaths(config,file).memory)
    const scope=memoryScope({actorId:'host'}),topic=destination,expectedDigest=digest
    try{
      let receipt
      if(command==='memory-body-time'){
        const [key,revision]=positional
        if(positional.length!==2||!key||!/^\d+$/.test(revision))throw new Error(usage)
        receipt=await store.reconcileLegacyBodyUpdatedAt(scope,{topic,key,expectedRevision:Number(revision),expectedDigest})
      }else{
        const entries=positional.map(value=>{
          const match=/^([^:]+):(\d+)$/.exec(value)
          if(!match)throw new Error(usage)
          return {key:match[1],expectedRevision:Number(match[2])}
        })
        receipt=await store.reconcileLegacyBodyUpdatedAtBatch(scope,{topic,entries,expectedDigest})
      }
      console.log(JSON.stringify(receipt,null,2))
    }finally{await store.close()}
  }else{
    if(!['paths','backup','restore'].includes(command)||options.some(option=>option!=='--include-secrets')||command!=='paths'&&!destination)throw new Error(usage)
    const config=await loadConfig(file)
    console.log(JSON.stringify(command==='paths'?pathInventory(config,file):command==='backup'?await backupData(config,destination,{includeSecrets:options.includes('--include-secrets')}):await restoreData(config,destination),null,2))
  }
}catch(error){console.error(error.code??error.message);process.exitCode=1}
