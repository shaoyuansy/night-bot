import assert from 'node:assert/strict'
import test from 'node:test'
import {createWorkLearningQueue,workLearningCandidate} from '../src/memory/work-learning.js'

test('post-work learning covers both an unsaved success and a success with a partial native save',()=>{
  const task={status:'completed',taskId:'w',completion:{commandId:'c'}}
  const decision={workConclusion:'achieved',evidence:['observed exact behavior']}
  assert.deepEqual(workLearningCandidate(task,decision,false),{taskId:'w',commandId:'c'})
  assert.deepEqual(workLearningCandidate(task,decision,true),{taskId:'w',commandId:'c'})
  for(const saved of [undefined,null])assert.equal(workLearningCandidate(task,decision,saved),undefined)
  for(const ignored of [
    {...task,status:'active'},{...task,metadata:{internalReview:true}},{...task,metadata:{progressReassessment:true}},
    {...task,metadata:{work:{parentTaskId:'parent'}}},{...task,completion:undefined},
  ])assert.equal(workLearningCandidate(ignored,decision,false),undefined)
  for(const ignored of [{...decision,workConclusion:'not-achieved'},{...decision,evidence:[' ']},{...decision,evidence:undefined}])
    assert.equal(workLearningCandidate(task,ignored,false),undefined)
})

test('work learning queue is detached, bounded and serial, isolates review failures and cancels on close',async()=>{
  const first=Promise.withResolvers(),released=Promise.withResolvers(),seen=[],errors=[]
  const q=createWorkLearningQueue(async({commandId},signal)=>{
    seen.push(commandId)
    if(commandId==='a'){first.resolve();await released.promise}
    if(commandId==='b')throw Error('failed review')
    if(commandId==='d')await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
  },{capacity:1,onError:error=>errors.push(error.message)})
  const put=commandId=>q.offer({commandId,taskId:commandId})
  assert.equal(put('a'),true)
  assert.deepEqual(seen,[])
  assert.equal(put('a'),false)
  await first.promise
  assert.equal(put('a'),false)
  assert.equal(put('b'),true)
  assert.equal(put('c'),false)
  released.resolve()
  await q.whenIdle()
  assert.deepEqual(seen,['a','b'])
  assert.deepEqual(errors,['failed review'])
  assert.equal(put('d'),true)
  await Promise.resolve()
  await q.close()
  assert.deepEqual(seen,['a','b','d'])
  assert.equal(put('e'),false)
})
