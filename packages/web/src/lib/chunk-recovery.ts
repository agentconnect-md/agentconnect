/** sessionStorage key pacing the reloads one tab makes while its build's assets are unreachable. */
export const CHUNK_RELOAD_KEY = 'ac:chunk-reload'

/** Reloads one tab may make before it gives up, and the span they count over. */
export const CHUNK_RELOAD_LIMIT = 5
export const CHUNK_RELOAD_WINDOW_MS = 5 * 60_000

/** Root-layout script: a `/_next/static` asset failing before load (another build's replica mid-rollout) reloads the page, at once then after 5–40 s. */
export const CHUNK_RECOVERY_INIT = `(function(w){var k=${JSON.stringify(CHUNK_RELOAD_KEY)},p=false;w.addEventListener('error',function(e){var t=e.target,u;if(t&&t!==w&&(t.tagName==='SCRIPT'||(t.tagName==='LINK'&&t.rel==='stylesheet')))u=t.src||t.href;else if(e.error&&e.error.name==='SyntaxError')u=e.filename;if(p||typeof u!=='string'||u.indexOf('/_next/static/')<0||w.document.readyState==='complete')return;var now=Date.now(),n=0,f=now;try{var s=JSON.parse(w.sessionStorage.getItem(k)||'null');if(s&&now-s.t<${CHUNK_RELOAD_WINDOW_MS}){n=s.n;f=s.t}}catch(x){}if(n>=${CHUNK_RELOAD_LIMIT})return;p=true;try{w.sessionStorage.setItem(k,JSON.stringify({n:n+1,t:f}))}catch(x){}w.setTimeout(function(){w.location.reload()},n?2500*Math.pow(2,n):0)},true)})(window)`
