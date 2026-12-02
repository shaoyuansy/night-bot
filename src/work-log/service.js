import {Service} from '@deepseek-ai/cordis'
import {resolveWorkLogConfig} from './config.js'
import {DailyWorkLog} from './runner.js'
import {collectWorkLogEvidence} from './evidence.js'
import {summarizeWorkLog} from './summary.js'
import {workLogSecrets} from './redaction.js'

/** Private operator-owned diary. No message delivery, model tools, business
 * mutation, credential export or additional task is created by the diary.
 * Its daily tick also invokes the separate Host curation job. */
export default class WorkLog extends Service {
 static inject=['runtimePaths','sessionPersistence','schedule','credentials']
 constructor(ctx,config={}){
  super(ctx,'workLog');this.host=ctx;this.config=resolveWorkLogConfig(config,{env:ctx.get('launchEnvironment')??process.env});this.runner=null;this.closed=false;this.abort=new AbortController()
  ctx.on('night/ready',application=>{void this.attach(application).catch(error=>ctx.logger.warn('daily work log: '+(error.code??'WORK_LOG_START_FAILED')))})
  ctx.on('night/stopping',()=>this.close())
  ctx.effect(()=>()=>this.close(),'daily work log drain')
  this.fullConfig=config
 }
 async attach(application){
  if(this.closed||this.runner)return
  this.runner=new DailyWorkLog({paths:this.host.runtimePaths,config:this.config,
   collect:async options=>{
    const evidence=await collectWorkLogEvidence({...options,store:application.tasks.store,persistence:this.host.sessionPersistence,schedule:this.host.schedule})
    if(evidence.active&&!this.closed){
     const secrets=await workLogSecrets(this.fullConfig,this.host.credentials,this.host.get('launchEnvironment'))
     evidence.summary=await summarizeWorkLog({...options,evidence,secrets,signal:this.abort.signal,resolve:signal=>{
      const official=this.host.get('nativePiProvider')?.official
      return official?.resolve({...this.fullConfig.model,signal})
     }})
     if(evidence.summary.status==='fallback'){
      const {stage,code}=evidence.summary
      this.host.logger.warn(`daily work log: ${options.day} ${stage} ${code}`)
     }
    }
    return evidence
   },
   curate:application.tasks.curateDailyReview?options=>application.tasks.curateDailyReview({...options,signal:this.abort.signal}):undefined,
   curateKnowledge:application.tasks.curateChannelKnowledge
    ?options=>application.tasks.curateChannelKnowledge({...options,signal:this.abort.signal}):undefined,
   listCompletions:application.tasks.listDailyCompletions?options=>application.tasks.listDailyCompletions({...options,signal:this.abort.signal}):undefined,
   reviewTasks:application.tasks.reviewDailyTasks?batch=>application.tasks.reviewDailyTasks(batch,{signal:this.abort.signal}):undefined,
   secrets:()=>workLogSecrets(this.fullConfig,this.host.credentials,this.host.get('launchEnvironment')),
   onError:code=>this.host.logger.warn('daily work log: '+code)})
  await this.runner.start()
 }
 async close(){this.closed=true;this.abort.abort();await this.runner?.close()}
}
