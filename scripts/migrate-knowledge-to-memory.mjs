#!/usr/bin/env node
import {migrateKnowledgeToMemory} from '../src/memory/knowledge-migration.js'
const [mode,root,digest,...rest]=process.argv.slice(2)
try{
 if(!root||rest.length||mode!=='--check'&&mode!=='--apply'||mode==='--check'&&digest||mode==='--apply'&&!digest)throw Error('Usage: node scripts/migrate-knowledge-to-memory.mjs --check ROOT | --apply ROOT EXPECTED_DIGEST')
 console.log(JSON.stringify(await migrateKnowledgeToMemory(root,{apply:mode==='--apply',expectedDigest:digest})))
}catch(error){console.error(JSON.stringify({ok:false,code:error.code??'KNOWLEDGE_MIGRATION_FAILED'}));process.exitCode=1}
