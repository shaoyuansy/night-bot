import {z} from 'zod'
import {failure} from '../runtime/files.js'

// Historical storage address only; never a separate prompt or tool mode.
export const STANDING_TOPIC='standing-instructions'
const id=z.string().min(1).max(256)
const scopeSchema=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('actor'),id:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
 z.object({kind:z.literal('conversation'),id}).strict(),
 z.object({kind:z.literal('bot')}).strict(),
])
export function checkedInstructionScope(value){const parsed=scopeSchema.safeParse(value);if(!parsed.success)throw failure('MEMORY_INSTRUCTION_SCOPE_INVALID');return parsed.data}
export function legacyMemorySubjects(scope,subjects){
 scope=checkedInstructionScope(scope)
 return subjects.filter(subject=>scope.kind==='bot'||scope.kind==='actor'&&subject.actor===scope.id||scope.kind==='conversation'&&subject.conversationId===scope.id)
}
