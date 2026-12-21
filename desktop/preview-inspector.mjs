const NONCE_RE = /^[a-f0-9]{16,64}$/u;
const SENSITIVE_ATTR_RE = /(?:password|token|secret|auth|cookie|key|session)/iu;

/**
 * Build a self-contained, zero-dependency DOM element picker script injected ONLY
 * into opt-in Design Mode previews (`?__tf_inspect=<nonce>`).
 * Redacts password/hidden values & query strings before posting to `window.parent` (C07 / R9).
 * @param {string} nonce
 */
export function buildDesignInspectorScript(nonce) {
  if (!NONCE_RE.test(String(nonce || ''))) {
    throw new Error('无效的预览检查器 nonce。');
  }
  const safeNonce = JSON.stringify(nonce);
  return `<script data-tf-inspector="1">(function(){
var NONCE=${safeNonce};
var active=false;
var box=null;
var badge=null;
function ensureOverlay(){
  if(box)return;
  box=document.createElement('div');
  box.setAttribute('data-tf-overlay','1');
  box.style.cssText='position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #2563eb;background:rgba(37,99,235,0.12);border-radius:4px;display:none;transition:all 40ms ease;';
  badge=document.createElement('div');
  badge.setAttribute('data-tf-overlay','1');
  badge.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;background:#1d4ed8;color:#fff;font:11px/1.35 ui-monospace,monospace;padding:2px 6px;border-radius:4px;display:none;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  document.documentElement.appendChild(box);
  document.documentElement.appendChild(badge);
}
function hideOverlay(){if(box)box.style.display='none';if(badge)badge.style.display='none';}
function cssSelector(el){
  if(!el||el.nodeType!==1)return '';
  if(el.id)return '#'+CSS.escape(el.id);
  var parts=[];
  var cur=el;
  for(var d=0;cur&&cur.nodeType===1&&d<5;d++){
    var seg=cur.tagName.toLowerCase();
    if(cur.classList&&cur.classList.length){
      var cls=Array.prototype.slice.call(cur.classList,0,2).map(function(c){return '.'+CSS.escape(c);}).join('');
      seg+=cls;
    }
    var parent=cur.parentElement;
    if(parent){
      var siblings=Array.prototype.filter.call(parent.children,function(n){return n.tagName===cur.tagName;});
      if(siblings.length>1)seg+=':nth-of-type('+(siblings.indexOf(cur)+1)+')';
    }
    parts.unshift(seg);
    if(parent&&parent.id){parts.unshift('#'+CSS.escape(parent.id));break;}
    cur=parent;
  }
  return parts.join(' > ');
}
function sanitizeHtml(el){
  try{
    var clone=el.cloneNode(true);
    var inputs=clone.querySelectorAll?clone.querySelectorAll('input,textarea,select'):[];
    for(var i=0;i<inputs.length;i++){
      var inp=inputs[i];
      inp.removeAttribute('value');
      if(inp.type==='password'||inp.type==='hidden')inp.setAttribute('data-redacted','1');
    }
    var raw=String(clone.outerHTML||'').replace(/\\s+/g,' ').trim();
    return raw.length>1400?raw.slice(0,1400)+'…':raw;
  }catch(_e){return '';}
}
function sanitizeText(el){
  try{
    if(el.tagName==='INPUT'&&(el.type==='password'||el.type==='hidden'))return '[REDACTED]';
    var t=String(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();
    return t.length>300?t.slice(0,300)+'…':t;
  }catch(_e){return '';}
}
function pickStyles(el){
  try{
    var cs=window.getComputedStyle(el);
    var keys=['display','position','color','backgroundColor','fontSize','fontWeight','padding','margin','borderRadius','width','height','gap'];
    var out={};
    for(var i=0;i<keys.length;i++)out[keys[i]]=cs[keys[i]]||'';
    return out;
  }catch(_e){return {};}
}
function isOverlay(el){return !el||el===document.documentElement||el===document.body||(el.getAttribute&&el.getAttribute('data-tf-overlay')==='1');}
document.addEventListener('mousemove',function(ev){
  if(!active)return;
  var el=ev.target;
  if(isOverlay(el)){hideOverlay();return;}
  ensureOverlay();
  var r=el.getBoundingClientRect();
  box.style.display='block';
  box.style.left=r.left+'px';box.style.top=r.top+'px';box.style.width=r.width+'px';box.style.height=r.height+'px';
  badge.style.display='block';
  badge.textContent=cssSelector(el)+' ('+Math.round(r.width)+'x'+Math.round(r.height)+')';
  badge.style.left=Math.max(4,r.left)+'px';
  badge.style.top=Math.max(4,r.top-22)+'px';
},true);
document.addEventListener('click',function(ev){
  if(!active)return;
  var el=ev.target;
  if(isOverlay(el))return;
  ev.preventDefault();ev.stopPropagation();
  var r=el.getBoundingClientRect();
  var payload={
    type:'tf-design-select',
    nonce:NONCE,
    element:{
      selector:cssSelector(el),
      tagName:String(el.tagName||'').toLowerCase(),
      id:el.id||'',
      classList:el.classList?Array.prototype.slice.call(el.classList,0,12):[],
      text:sanitizeText(el),
      outerHtml:sanitizeHtml(el),
      styles:pickStyles(el),
      rect:{x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)},
      viewport:{width:window.innerWidth,height:window.innerHeight},
      sanitizedUrl:location.origin+location.pathname
    }
  };
  try{window.parent.postMessage(payload,'*');}catch(_e){}
},true);
window.addEventListener('message',function(ev){
  var d=ev&&ev.data;
  if(!d||d.nonce!==NONCE)return;
  if(d.type==='tf-inspect-toggle'){
    active=Boolean(d.enabled);
    if(!active)hideOverlay();
  }
});
})();</script>`;
}

/**
 * Inject the Design Mode inspector script into an HTML response body when opted in.
 * @param {Buffer | string} rawHtml
 * @param {string} nonce
 */
export function injectDesignInspectorHtml(rawHtml, nonce) {
  const html = Buffer.isBuffer(rawHtml) ? rawHtml.toString('utf8') : String(rawHtml ?? '');
  const script = buildDesignInspectorScript(nonce);
  const idx = html.search(/<\/body\s*>/iu);
  const next = idx >= 0 ? `${html.slice(0, idx)}${script}${html.slice(idx)}` : `${html}${script}`;
  return Buffer.from(next, 'utf8');
}

/**
 * Validate and sanitize a `tf-design-select` payload received from a preview frame (C07 / R9).
 * Rejects spoofed/wrong-nonce/wrong-origin messages and strips sensitive values.
 * @param {any} data
 * @param {{ expectedNonce: string, expectedOrigin: string, actualOrigin: string, sameFrame: boolean }} check
 */
function sanitizeInspectorStyles(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw).slice(0, 16)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 120);
  }
  return out;
}

function normalizeBox(raw, keys) {
  if (!raw || typeof raw !== 'object') return null;
  return Object.fromEntries(keys.map(k => [k, Number(raw[k] || 0)]));
}

function isValidInspectorEnvelope(data, { expectedNonce, expectedOrigin, actualOrigin, sameFrame }) {
  if (!sameFrame || !actualOrigin || actualOrigin !== expectedOrigin) return false;
  if (!expectedNonce || data?.type !== 'tf-design-select' || data.nonce !== expectedNonce) return false;
  return Boolean(data.element && typeof data.element === 'object');
}

export function validateInspectorSelectionMessage(data, check) {
  if (!isValidInspectorEnvelope(data, check)) return null;
  const el = data.element;
  const selector = String(el.selector || '').trim().slice(0, 400);
  const tagName = String(el.tagName || '').trim().toLowerCase().slice(0, 40);
  if (!selector && !tagName) return null;
  const sensitive = SENSITIVE_ATTR_RE.test(selector) || SENSITIVE_ATTR_RE.test(String(el.id || ''));
  const text = sensitive ? '[REDACTED]' : String(el.text || '').replace(/\s+/gu, ' ').trim().slice(0, 300);
  const classList = Array.isArray(el.classList) ? el.classList.slice(0, 12).map(c => String(c).slice(0, 60)) : [];
  return {
    selector,
    tagName,
    id: String(el.id || '').slice(0, 80),
    classList,
    text,
    outerHtml: String(el.outerHtml || '').slice(0, 1400),
    styles: sanitizeInspectorStyles(el.styles),
    rect: normalizeBox(el.rect, ['x', 'y', 'width', 'height']),
    viewport: normalizeBox(el.viewport, ['width', 'height']),
    sanitizedUrl: String(el.sanitizedUrl || '').split('?')[0].split('#')[0].slice(0, 300),
  };
}
