#!/usr/bin/env node
import {createHash,randomUUID} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {readFile,lstat,stat,link,open,unlink} from 'node:fs/promises'
import {parseArgs} from 'node:util'
import {resolve} from 'node:path'
import {loadConfig} from '../src/config.js'
import {runtimePaths} from '../src/runtime/paths.js'
import {readSharedOperatorToken,SHARED_OPERATOR_ROUTE,SHARED_UPLOAD_METADATA,SHARED_UPLOAD_METADATA_LIMIT} from '../src/shared-resources/operator.js'

try{
 const {positionals:[configPath,requestPath],values}=parseArgs({args:process.argv.slice(2),allowPositionals:true,options:{
  file:{type:'string'},output:{type:'string'},help:{type:'boolean'},
 }})
 if(values.help){console.log('Usage: node bin/night-bot-shared.js CONFIG REQUEST.json [--file INPUT_FILE | --output NEW_FILE]');process.exit(0)}
 if(!configPath||!requestPath||values.file&&values.output)throw Error('SHARED_USAGE')
 const configFile=resolve(configPath),config=await loadConfig(configFile)
 const host=config.resident?.host??'127.0.0.1',port=config.resident?.port??18998
 if(!['127.0.0.1','localhost','::1'].includes(host)||!Number.isInteger(port)||port<1||port>65535)throw Error('SHARED_LOCAL_ENDPOINT_REQUIRED')
 if((await stat(requestPath)).size>65536)throw Error('SHARED_REQUEST_TOO_LARGE')
 const input=JSON.parse(await readFile(requestPath,'utf8'))
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.hasOwn(input,'contentBase64'))throw Error('SHARED_INVALID')
 if(values.output&&input.action!=='read')throw Error('SHARED_USAGE')
 const token=await readSharedOperatorToken(runtimePaths(config,configFile))
 const metadata=JSON.stringify(input)
 if(metadata.includes(token))throw Error('SHARED_INVALID')
 const headers={authorization:'Bearer '+token,'content-type':'application/json'}
 let body=metadata
 if(values.file){
  if(!['publish','update'].includes(input.action)||input.kind!=='file')throw Error('SHARED_USAGE')
  const info=await lstat(values.file)
  if(!info.isFile()||info.isSymbolicLink()||!Number.isSafeInteger(info.size))throw Error('SHARED_INVALID')
  const encoded=Buffer.from(metadata).toString('base64url')
  if(encoded.length>SHARED_UPLOAD_METADATA_LIMIT)throw Error('SHARED_REQUEST_TOO_LARGE')
  headers['content-type']='application/octet-stream'
  headers[SHARED_UPLOAD_METADATA]=encoded
  body=createReadStream(values.file)
 }
 const response=await fetch(`http://${host==='::1'?'[::1]':host==='localhost'?'127.0.0.1':host}:${port}${SHARED_OPERATOR_ROUTE}`,
  {method:'POST',headers,body,redirect:'error',...values.file?{duplex:'half'}:values.output?{}:{signal:AbortSignal.timeout(30000)}})
 if(response.ok&&response.headers.get('content-type')==='application/octet-stream'){
  if(!values.output){await response.body?.cancel();throw Error('SHARED_OUTPUT_REQUIRED')}
  const size=Number(response.headers.get('content-length')),sha256=response.headers.get('x-night-resource-sha256')
  if(!response.body||!response.headers.has('content-length')||!Number.isSafeInteger(size)||size<0||!/^[a-f0-9]{64}$/u.test(sha256??''))throw Error('SHARED_INTEGRITY')
  const pending=values.output+'.pending-'+randomUUID()
  const handle=await open(pending,'wx',0o600)
  try{
   const digest=createHash('sha256');let received=0
   for await(const chunk of response.body){
    received+=chunk.length
    if(received>size)throw Error('SHARED_INTEGRITY')
    digest.update(chunk);await handle.writeFile(chunk)
   }
   if(received!==size||digest.digest('hex')!==sha256)throw Error('SHARED_INTEGRITY')
   await handle.close()
   await link(pending,values.output)
  }finally{await handle.close();await unlink(pending)}
  console.log(JSON.stringify({status:'saved',id:response.headers.get('x-night-resource-id'),version:Number(response.headers.get('x-night-resource-version')),size,sha256}))
 }else{
  const value=await response.json()
  if(!response.ok||value.error)throw Error(value.error??'SHARED_REQUEST_FAILED')
  console.log(JSON.stringify(value,null,2))
 }
}catch(error){
 const message=typeof error?.message==='string'&&/^SHARED_[A-Z_]+$/u.test(error.message)?error.message:'SHARED_REQUEST_FAILED'
 console.error(message)
 process.exitCode=1
}
