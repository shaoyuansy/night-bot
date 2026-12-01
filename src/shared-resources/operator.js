import {randomUUID} from 'node:crypto'
import {operatorCapability} from '../runtime/operator-capability.js'
import {localRequest} from '../settings/http.js'
import {mkdir,mkdtemp,open,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {LEGACY_INLINE_FILE_BYTES,sharedFileInput} from './file-input.js'
const capability=operatorCapability({filename:'shared-resources-operator.credentials.json',prefix:'SHARED_OPERATOR'})
export const createSharedOperatorAuth=capability.createAuth
export const readSharedOperatorToken=capability.readToken
export const SHARED_OPERATOR_ROUTE='/operator/shared-resources'
export const SHARED_UPLOAD_METADATA='x-night-resource-request'
export const SHARED_UPLOAD_METADATA_LIMIT=8192
const send=(response,status,value)=>{
 response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'})
 response.end(JSON.stringify(value))
}
const maxBody=4*Math.ceil(LEGACY_INLINE_FILE_BYTES/3)+65536
const fail=code=>{throw Object.assign(Error(code),{code})}
function containsFileSecret(bytes,auth){
 // The local operator secret is a 64-character ASCII hex token. Scan with
 // overlap to retain exact matching even across chunks without stringifying
 // an entire 200 MiB binary file (control bytes expand in JSON).
 for(let offset=0;offset<bytes.length;offset+=65536){
  if(auth.containsSecret(bytes.subarray(Math.max(0,offset-64),offset+65536).toString('utf8')))return true
 }
 return false
}
const contentType=request=>request.headers['content-type']?.split(';')[0].trim()
function decodeUpload(request){
 const encoded=request.headers[SHARED_UPLOAD_METADATA]
 if(typeof encoded!=='string'||encoded.length>SHARED_UPLOAD_METADATA_LIMIT||!/^[A-Za-z0-9_-]+$/u.test(encoded))fail('SHARED_INVALID')
 try{
  const raw=Buffer.from(encoded,'base64url')
  if(raw.toString('base64url')!==encoded)fail('SHARED_INVALID')
  const value=JSON.parse(raw.toString('utf8'))
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.hasOwn(value,'contentBase64')||
   !['publish','update'].includes(value.action)||value.kind!=='file')fail('SHARED_INVALID')
  return value
 }catch{fail('SHARED_INVALID')}
}
async function spool(request,path,auth){
 const file=await open(path,'wx',0o600)
 try{
  let overlap=Buffer.alloc(0),invalid=false
  for await(const chunk of request){
   if(invalid)continue
   const data=Buffer.concat([overlap,chunk])
   if(containsFileSecret(data,auth)){invalid=true;continue}
   overlap=Buffer.from(data.subarray(-64))
   await file.writeFile(chunk)
  }
  if(invalid)fail('SHARED_INVALID')
 }finally{await file.close()}
}
async function body(request){
 if(contentType(request)!=='application/json')fail('SHARED_INVALID')
 const chunks=[];let size=0
 for await(const chunk of request){size+=chunk.length;if(size>maxBody)fail('SHARED_TOO_LARGE');chunks.push(chunk)}
 let input;try{const raw=Buffer.concat(chunks,size);chunks.length=0;input=JSON.parse(raw.toString('utf8'))}catch{fail('SHARED_INVALID')}
 if(!input||typeof input!=='object'||Array.isArray(input))fail('SHARED_INVALID')
 return input
}
export function createSharedOperatorHttp({auth,execute,uploadDirectory=tmpdir()}){
 return async(request,response)=>{
  if((request.url??'').split('?')[0]!==SHARED_OPERATOR_ROUTE)return false
  if(request.method!=='POST'||request.url!==SHARED_OPERATOR_ROUTE){send(response,404,{error:'SHARED_ROUTE_INVALID'});return true}
  if(!localRequest(request)||!auth.available||!await auth.authorize(request)){send(response,403,{error:'SHARED_OPERATOR_FORBIDDEN'});return true}
  let temporary
  try{
   const upload=contentType(request)==='application/octet-stream'
   const {contentBase64,requestId=randomUUID(),...args}=upload?decodeUpload(request):await body(request)
   if(auth.containsSecret(args))fail('SHARED_INVALID')
   if(args.action==='forward')fail('SHARED_INVALID')
   let bytes,file
   if(upload){
    await mkdir(uploadDirectory,{recursive:true,mode:0o700})
    temporary=await mkdtemp(join(await realpath(uploadDirectory),'night-bot-shared-'))
    const path=join(temporary,'upload')
    await spool(request,path,auth)
    if(!await auth.authorize(request))fail('SHARED_FORBIDDEN')
    file=sharedFileInput(path)
   }else if(contentBase64!==undefined){
    if(!['publish','update'].includes(args.action)||typeof contentBase64!=='string'||contentBase64.length>maxBody)fail('SHARED_INVALID')
    const padding=contentBase64.endsWith('==')?2:contentBase64.endsWith('=')?1:0
    if(contentBase64.length%4!==0)fail('SHARED_INVALID')
    if(contentBase64.length/4*3-padding>LEGACY_INLINE_FILE_BYTES)fail('SHARED_TOO_LARGE')
    bytes=Buffer.from(contentBase64,'base64')
    if(bytes.toString('base64')!==contentBase64||containsFileSecret(bytes,auth))fail('SHARED_INVALID')
   }
   const output=await execute(args,{bytes,file,requestId,streamFile:true,validate:async()=>{
    if(response.destroyed||!await auth.authorize(request))fail('SHARED_FORBIDDEN')
   }})
   if((output.file||output.bytes)&&args.action==='read'){
    const filename=encodeURIComponent(output.result.fileName).replace(/[!'()*]/g,character=>'%'+character.charCodeAt(0).toString(16))
    response.writeHead(200,{'content-type':'application/octet-stream','x-content-type-options':'nosniff',
     'cache-control':'no-store','content-length':output.file?.size??output.bytes.length,'content-disposition':"attachment; filename*=UTF-8''"+filename,
     'x-night-resource-id':output.result.id,'x-night-resource-version':String(output.result.version),'x-night-resource-sha256':output.result.sha256})
    if(output.file)await pipeline(Readable.from(output.file.chunks(),{objectMode:false}),response)
    else response.end(output.bytes)
   }else send(response,200,auth.redact(output.result))
  }catch(error){
   const code=typeof error?.code==='string'&&/^SHARED_[A-Z_]+$/.test(error.code)?error.code:'SHARED_UNAVAILABLE'
   if(response.headersSent||response.destroyed){response.destroy();return true}
   send(response,code==='SHARED_FORBIDDEN'?403:/NOT_FOUND|WITHDRAWN/.test(code)?404:/CONFLICT/.test(code)?409:code==='SHARED_TOO_LARGE'?413:code==='SHARED_UNAVAILABLE'?503:400,{error:code})
  }finally{if(temporary)await rm(temporary,{recursive:true,force:true}).catch(()=>{})}
  return true
 }
}
