import {createHash} from 'node:crypto'

// This runs in the reader process. Report only an exact, complete text
// observation; missing messages/partial payloads never advance the cursor.
export function channelMessageProgress(message,target,conversationId){
 if(message?.messageId!==target||message.conversationId!==conversationId||
   message.truncated||message.incomplete||typeof message.text!=='string')return {complete:false}
 const evidence=message.text.slice(0,1600).trim()
 if(!evidence)return {complete:false}
 const cursor=createHash('sha256').update(JSON.stringify([message.messageId,message.messageVersion,message.text])).digest('hex')
 return {complete:true,cursor,evidence}
}
