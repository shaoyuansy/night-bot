// Trusted, process-local evidence only. A tool payload or error code does not
// become a receipt by assertion. This evidence never grants authority to replay.
const outcomes=new WeakMap()
export function reportToolEffect(value,effect){
 outcomes.set(value,effect)
 return value
}
export const reportedToolEffect=value=>outcomes.get(value)

function guidance(effect){
 switch(effect){
  case 'not-executed':return ['Not executed','']
  case 'confirmed':return ['Execution confirmed','Read the existing result, receipt or target state; do not repeat the operation to recover the response.']
  default:return ['Effect unknown','Check the existing result, receipt or target state before retrying; do not replay blindly.']
 }
}

export function toolEffectText(effect,reason,next){
 const [label,defaultNext]=guidance(effect)
 next??=defaultNext
 return `${label}: ${reason}${next?' '+next:''}`
}

export function toolEffectContent(effect,content,next){
 const index=content.findIndex(block=>block.type==='text')
 if(index<0)return [...content,{type:'text',text:toolEffectText(effect,'No error text returned.',next)}]
 return content.map((block,i)=>i===index?{...block,text:toolEffectText(effect,block.text,next)}:block)
}
