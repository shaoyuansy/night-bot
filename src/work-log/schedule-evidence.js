import {localStamp,shiftDay} from './calendar.js'

const platformTools=new Set(['platform_schedule_submit','platform_schedule_update','platform_schedule_delete'])
const hostTools=new Set(['schedule_create','schedule_update','schedule_delete'])

// The journal already records successful schedule writes. Never read prompts
// or current schedule state to guess what had been registered by day-end.
export function recordScheduleWrite(row,plans){
 const message=row.type==='message'?row.message:null,tool=message?.toolName
 if(message?.role!=='toolResult'||message.isError||!platformTools.has(tool)&&!hostTools.has(tool))return
 const blocks=message.content
 if(!Array.isArray(blocks)||blocks.length!==1||blocks[0].type!=='text'||typeof blocks[0].text!=='string')return
 let receipt
 try{receipt=JSON.parse(blocks[0].text)}catch{return}
 if(!receipt||typeof receipt!=='object')return
 const platform=platformTools.has(tool),scheduleId=platform?receipt.scheduleId:receipt.id
 if(typeof scheduleId!=='string'||!scheduleId)return
 const prior=plans.get(scheduleId)
 if(prior&&Date.parse(prior.recordedAt)>Date.parse(row.timestamp))return
 if(tool==='platform_schedule_delete'&&receipt.status==='cancelled'||tool==='schedule_delete'&&receipt.deleted===true){
  plans.set(scheduleId,{recordedAt:row.timestamp});return
 }
 if(platform?!['scheduled','updated','unchanged'].includes(receipt.status):receipt.deliveryMode!=='host'||!['scheduled','overdue'].includes(receipt.state))return
 const at=platform?receipt.at:receipt.scheduledAt
 if(typeof at!=='string'||!Number.isFinite(Date.parse(at)))return
 plans.set(scheduleId,{id:row.id,at,recordedAt:row.timestamp,text:!platform&&typeof receipt.title==='string'&&receipt.title?receipt.title:'已登记排期 '+scheduleId})
}
export function nextDayPlans(plans,day,timezone){
 const next=shiftDay(day)
 return [...plans.values()].filter(row=>row.at&&localStamp(row.at,timezone)?.day===next)
  .map(({id,at,recordedAt,text})=>({id,at:recordedAt,text:text+'（计划执行：'+localStamp(at,timezone).day+' '+localStamp(at,timezone).time+'）'}))
}
