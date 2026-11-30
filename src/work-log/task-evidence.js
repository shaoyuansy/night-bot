import {inDay} from './calendar.js'

export async function* taskDayEvents(store,{day,timezone,cutoff}){
 let after=0,page
 do{
  page=await store.query({kind:'task.events',after,limit:100})
  for(const event of page.events)if(inDay(event.recordedAt,day,timezone,cutoff))yield event
  after=page.nextCursor
 }while(page.hasMore)
}
