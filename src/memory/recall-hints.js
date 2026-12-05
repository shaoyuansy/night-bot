// Rank only existing index descriptors. No second store, body read or model call.
const grams=value=>{
 const out=new Set()
 for(const part of String(value??'').normalize('NFKC').toLocaleLowerCase().match(/\p{Script=Han}+|[\p{L}\p{N}_-]+/gu)??[]){
  if(/^\p{Script=Han}/u.test(part)){
   for(let i=0;i+1<part.length;i++)out.add(part.slice(i,i+2))
  }else if(part.length>2)out.add(part)
 }
 return out
}

export function relatedMemoryHints(entries,texts,limit=3){
 const clauses=texts.flatMap(text=>String(text??'').slice(0,1200).split(/[。；！？\n;!?]/u)).filter(Boolean).slice(0,12)
 if(!clauses.length||!entries.length)return []
 // Build frequencies only for the terms this request can actually match.
 const requests=clauses.map(grams).filter(query=>query.size>1||[...query].some(term=>term.length>=4))
 const wanted=new Set(requests.flatMap(set=>[...set]))
 if(!wanted.size)return []
 const frequency=new Map(),hits=[]
 for(const row of entries){
  const title=grams(row.title),terms=grams(row.title+' '+row.summary),matched=[...wanted].filter(term=>terms.has(term))
  if(!matched.length)continue
  for(const term of matched)frequency.set(term,(frequency.get(term)??0)+1)
  hits.push({row,terms:new Set(matched),title})
 }
 const score=(doc,query)=>{
  const matching=[...query].filter(term=>doc.terms.has(term))
  if(matching.length<2&&!matching.some(term=>term.length>=4&&doc.title.has(term)&&frequency.get(term)===1))return 0
  return matching.reduce((sum,term)=>sum+Math.log1p(entries.length/(frequency.get(term)??1))*(doc.title.has(term)?1.5:1),0)
 }
 const best=requests.flatMap(query=>{
  let winner
  for(const doc of hits){
   const value=score(doc,query)
   if(value>0&&value>(winner?.score??0))winner={row:doc.row,score:value}
  }
  return winner?[winner]:[]
 }).sort((a,b)=>b.score-a.score)
 const out=[]
 // Give distinct requests in the same message a chance before adding alternates.
 for(const hit of best){
  if(!out.includes(hit.row))out.push(hit.row)
  if(out.length>=limit)break
 }
 return out
}

// Imported index descriptions can be excerpts from the old document. Offer only
// a link, and only when a unique whole title is present in the current request.
export function exactImportedMemoryLinks(entries,texts,limit=3){
 const normalize=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/(?:\u8fd9\u4e2a\u7fa4|\u5f53\u524d\u7fa4|\u672c\u7fa4)(?:\u7684)?/gu,'\u672c\u7fa4').replace(/[^\p{L}\p{N}]+/gu,' ').trim()
 const clauses=texts.slice(0,8).flatMap(text=>String(text??'').slice(0,1200).split(/[\n!?;。！？；]/u)).map(normalize).filter(Boolean).slice(0,12)
 const rows=entries.flatMap(row=>{
  const title=normalize(row.title)
  return title.replaceAll(' ','').length>=4?[{row,title,han:/\p{Script=Han}/u.test(title)}]:[]
 })
 const links=new Map()
 for(const clause of clauses){
  const matches=rows.filter(({title,han})=>han?clause.includes(title):(' '+clause+' ').includes(' '+title+' '))
  const best=matches.filter(({title})=>!matches.some(other=>other.title!==title&&other.title.includes(title)))
  if(best.length!==1)continue
  const row=best[0].row
  links.set(row.path,{...row,summary:'Reference only. Read this file to verify.'})
  if(links.size>=limit)break
 }
 return [...links.values()]
}
