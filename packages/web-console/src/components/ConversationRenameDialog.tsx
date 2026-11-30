import {useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent} from 'react';
import {RiCloseLine} from '@remixicon/react';
import {api, ApiError, type Conversation} from '../api';
import {Button, IconButton} from './BoardPrimitives';

export function ConversationRenameDialog({item, trigger, onClose, onSaved}: {
  item: Conversation;
  trigger: HTMLButtonElement;
  onClose: () => void;
  onSaved: () => void;
}) {
  const titleId=useId(), fieldId=useId();
  const dialog=useRef<HTMLDialogElement>(null), input=useRef<HTMLInputElement>(null);
  const working=useRef(false), composing=useRef(false), mounted=useRef(false);
  const [name,setName]=useState(item.name), [busy,setBusy]=useState(false), [error,setError]=useState(''), [stale,setStale]=useState(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[]);
  useLayoutEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    input.current?.select();
    return ()=>{
      if(element?.open)element.close();
      if(trigger.isConnected)trigger.focus({preventScroll:true});
    };
  },[trigger]);
  const submit=async(event:FormEvent)=>{
    event.preventDefault();
    if(working.current||composing.current||stale)return;
    const value=name.trim();
    if(!value||value.length>80){setError('请输入 1 至 80 个字符的会话名称。');input.current?.focus();return}
    if(value===item.name){onClose();return}
    working.current=true;setBusy(true);setError('');
    try{
      const result=await api<{id:string;name:string}>(`/conversations/${encodeURIComponent(item.id)}/name`,{method:'PATCH',body:{name:value,expectedName:item.customName??null}});
      if(result.id!==item.id||result.name!==value)throw new Error('INVALID_RESPONSE');
      if(mounted.current)onSaved();
    }catch(problem){
      if(!mounted.current)return;
      if(problem instanceof ApiError&&problem.code==='CONVERSATION_NAME_CONFLICT'){setStale(true);setError('会话名称已在别处更新。请关闭后重新打开。');}
      else if(problem instanceof ApiError&&problem.code==='CONVERSATION_NAME_INVALID')setError('名称含有不能使用的内容，请修改后保存。');
      else setError('未能确认是否保存。可以核对列表，或用同一名称重试。');
    }finally{working.current=false;if(mounted.current)setBusy(false)}
  };
  return <dialog ref={dialog} className="channel-create-dialog conversation-rename-dialog" aria-labelledby={titleId}
    onCancel={event=>{event.preventDefault();if(!working.current)onClose()}}>
    <header className="channel-create-heading"><h2 id={titleId}>重命名会话</h2>
      <IconButton label="关闭重命名" disabled={busy} onClick={onClose}><RiCloseLine size={19}/></IconButton>
    </header>
    <form className="channel-create-body" onSubmit={submit}
      onCompositionStart={()=>{composing.current=true}} onCompositionEnd={()=>{composing.current=false}}
      onKeyDown={event=>{if(event.key==='Enter'&&(composing.current||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229))event.preventDefault()}}>
      <div className="channel-create-field">
        <label htmlFor={fieldId}>会话名称</label>
        <input ref={input} id={fieldId} value={name} maxLength={80} autoFocus disabled={busy} autoComplete="off"
          aria-describedby={fieldId+'-help'+(error?' '+fieldId+'-error':'')}
          onChange={event=>{setName(event.target.value);if(!stale)setError('')}} />
        <p className="field-help" id={fieldId+'-help'}>只改控制台显示名称，不会修改渠道里的名称。</p>
        {error&&<p className="field-error" role="alert" id={fieldId+'-error'}>{error}</p>}
      </div>
      <div className="channel-create-actions">
        <Button type="submit" variant="primary" busy={busy} disabled={stale}>保存名称</Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
      </div>
    </form>
  </dialog>;
}
