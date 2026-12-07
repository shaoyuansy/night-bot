#!/usr/bin/env node
import {loadConfig} from '../src/config.js'
import {runRouterOperatorCli} from '../src/channels/router-operator.js'
const [configPath,...args]=process.argv.slice(2)
if(configPath==='--help'||args.includes('--help')){
 console.log('Usage: night-bot-router.js CONFIG inspect CONVERSATION_ID | CONFIG resume --proposal PROPOSAL.json [--check]\n       night-bot-router.js CONFIG dependency-recheck CONVERSATION_ID --source SOURCE_ID --version VERSION --task TASK_ID [--material-path EXACT_PATH] (--check | --digest SHA256)\n       night-bot-router.js CONFIG historical-review --check [--task-list IDS.json]\n       night-bot-router.js CONFIG historical-review start --digest SHA256 [--task-list IDS.json]\n       night-bot-router.js CONFIG historical-review status --digest SHA256 [--task TASK_ID]\n       night-bot-router.js CONFIG historical-close check --proposal EXACT.json\n       night-bot-router.js CONFIG historical-close start --digest SHA256 --proposal EXACT.json\n       night-bot-router.js CONFIG historical-close status --digest SHA256\ninspect returns {proposal,eventIds,pendingCount}; save only proposal as PROPOSAL.json. Run --check before resume. Dependency recheck --check returns {digest,count}; submit the verified digest to enqueue the review. Historical review --check returns the task counts and a digest for start; use status for the durable dispositions. Follow-up check/start accepts --proposal EXACT.json (explicit task rows), and status reads --digest SHA256. Historical close accepts an exact operator-reviewed proposal and closes only when every task is still eligible. A lost write response means RESULT_UNKNOWN: inspect the original inbox or review digest; never automatically retry.')
}else{
 const controller=new AbortController(),abort=()=>controller.abort()
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,abort)
 try{console.log(JSON.stringify(await runRouterOperatorCli(await loadConfig(configPath),args,{signal:controller.signal,configPath})))}
 catch(error){console.error(typeof error.code==='string'&&/^(?:(?:PI_)?ROUTER_|PI_BUSINESS_ADMISSION_)[A-Z_]+$/.test(error.code)?error.code:'ROUTER_OPERATOR_FAILED');process.exitCode=controller.signal.aborted?130:1}
 finally{for(const signal of ['SIGINT','SIGTERM'])process.removeListener(signal,abort)}
}
