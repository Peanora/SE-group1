import {useEffect,useRef,useState} from 'react';
import {FolderOpen,RotateCcw,Trash2,X} from 'lucide-react';
import {desktop, reason, type Preferences} from './bridge';

type Item = { id:string; name:string };
export type HistoryTarget = 'folders' | 'trash' | Item;

export function SessionHistory({target, prefs, deleted, projectId, close, changed}:{
  target:HistoryTarget;
  prefs:Preferences;
  deleted:Item[];
  projectId?:string;
  close:()=>void;
  changed:(next:Preferences,op:string,id?:string)=>void;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  useEffect(()=>{
    const modal=ref.current!;
    modal.showModal();
    return ()=>modal.close();
  },[]);
  async function apply(op:string,id?:string,path?:string) {
    if(pending) return;
    setPending(true);
    setError('');
    try {
      const next=await desktop<Preferences>(op,{projectId:id,path});
      changed(next,op,id);
      if(op!=='forgetRecent' && op!=='restoreSession') close();
    } catch(e) {
      setError(reason(e));
    } finally {setPending(false);}
  }
  const folders=prefs.recentFolders || [];
  const title=target==='folders'?'最近使用的目录':target==='trash'?'会话回收站':'删除会话？';
  return (
    <dialog ref={ref} className="sessionHistory" aria-label={title}
      onCancel={event=>{event.preventDefault();if(!pending) close();}}>
      <div className="historyTitle"><strong>{title}</strong>
        <button type="button" aria-label="关闭" disabled={pending} onClick={close}><X/></button>
      </div>
      {target==='folders' ? <>
        <p>选择目录关联到当前会话。移除记录会保留文件和已有的会话关联。</p>
        <div className="historyList">
          {!folders.length && <p>还没有使用过的目录。</p>}
          {folders.map(dir=><div key={dir}>
            <button type="button" className="historyEntry" disabled={pending} onClick={()=>void apply('useRecent',projectId,dir)}>
              <FolderOpen/><span>{dir.split(/[\\/]/).at(-1)||dir}<small>{dir}</small></span>
            </button>
            <button type="button" title="移除记录" aria-label={'移除记录 '+dir} disabled={pending}
              onClick={()=>void apply('forgetRecent',projectId,dir)}><X/></button>
          </div>)}
        </div>
        <button type="button" className="primary" disabled={pending} onClick={()=>void apply('pick',projectId)}>浏览其他目录…</button>
      </> : target==='trash' ? <>
        <p>恢复后，会话和原来的目录关联将重新出现在左侧。</p>
        <div className="historyList">
          {!deleted.length && <p>回收站为空</p>}
          {deleted.map(item=><div key={item.id}>
            <span>{item.name}<small>{prefs.folders[item.id]}</small></span>
            <button type="button" disabled={pending} onClick={()=>void apply('restoreSession',item.id)}><RotateCcw/>恢复</button>
          </div>)}
        </div>
      </> : <>
        <p>将「{target.name}」移到会话回收站？可以随时恢复。项目文件、运行记录和交付物都会保留。</p>
        <div className="end">
          <button type="button" disabled={pending} onClick={close}>取消</button>
          <button type="button" className="historyDelete" disabled={pending} onClick={()=>void apply('trashSession',target.id)}><Trash2/>移到回收站</button>
        </div>
      </>}
      {error && <p role="alert">{error}</p>}
    </dialog>
  );
}
