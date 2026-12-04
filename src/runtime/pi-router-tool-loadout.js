export const ROUTER_TOOL_SEARCH='tool_search'

const legacyMaintenance=/^resident_(?:memory_(?:remember|forget|review|reconcile)|resource_temperature|skill_mutate)$/u
export function routerDeferredTool(name){return legacyMaintenance.test(name)}
export function routerTurnToolNames(active){
 return active.includes(ROUTER_TOOL_SEARCH)?active.filter(name=>!routerDeferredTool(name)):active
}
