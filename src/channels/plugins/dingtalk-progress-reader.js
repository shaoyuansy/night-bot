import {createDwsAdapter} from '../../../packages/dingtalk-core/dws-adapter.js'
import {createNodeDwsRunner} from '../../../packages/dingtalk-core/dws-runner.js'
import {dwsEnvironment} from './dws-environment.js'
import {channelMessageProgress} from '../external-progress-message.js'

export async function readExternalProgress({target,channel},options,{signal}){
 if(channel?.channelId!==options.channelId||channel.type!==options.type||channel.conversationId!==options.conversationId)
   return {complete:false}
 const env=dwsEnvironment(options.paths,options.privateHome,options.cache,{accountMode:options.accountMode})
 const runner=createNodeDwsRunner({executable:options.executable,cwd:options.cwd,env})
 const adapter=createDwsAdapter({enabled:true,writesAuthorized:false,profile:options.profile,runner:{run:args=>runner.run(args,{signal})}})
 const message=await adapter.readMessage(channel.conversationId,target)
 return channelMessageProgress(message,target,channel.conversationId)
}
