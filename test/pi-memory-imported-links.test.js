import test from 'node:test'
import assert from 'node:assert/strict'
import {exactImportedMemoryLinks} from '../src/memory/recall-hints.js'
const entry=(title,path)=>({title,path,summary:'Do not inject this old document excerpt'})
const company=entry('\u516c\u53f8\u8054\u7cfb\u4eba\u540d\u518c','company/contact.md')
const group=entry('\u672c\u7fa4\u8054\u7cfb\u4eba\u540d\u518c','group/contact.md')
test('an exact migrated title provides the canonical link, but not its old excerpt',()=>{
 assert.deepEqual(exactImportedMemoryLinks([company,group],['\u67e5\u4e00\u4e0b\u516c\u53f8\u8054\u7cfb\u4eba\u540d\u518c']).map(row=>row.path),[company.path])
 assert.equal(exactImportedMemoryLinks([company,group],[group.title])[0].summary.includes('old document'),false)
 assert.deepEqual(exactImportedMemoryLinks([company,group],['\u8054\u7cfb\u4eba\u540d\u518c']),[])
 assert.deepEqual(exactImportedMemoryLinks([company,group],['\u8fd9\u4e2a\u7fa4\u7684\u8054\u7cfb\u4eba\u540d\u518c']).map(row=>row.path),[group.path])
})
test('offers no singular result for equal titles or mixed unrelated references',()=>{
 assert.deepEqual(exactImportedMemoryLinks([company,{...company,path:'other.md'}],[company.title]),[])
 assert.deepEqual(exactImportedMemoryLinks([company,group],[company.title+' '+group.title]),[])
 assert.deepEqual(exactImportedMemoryLinks([company,group],[company.title+'!'+group.title]).map(row=>row.path),[company.path,group.path])
})
test('stable word boundaries for Latin titles, no substring of a larger term',()=>{
 const topic=entry('Export policy','export/policy.md')
 assert.deepEqual(exactImportedMemoryLinks([topic],['check export policy now']).map(row=>row.path),[topic.path])
 assert.deepEqual(exactImportedMemoryLinks([topic],['check reexport policy now']),[])
})
