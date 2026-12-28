import {KSM_COURT_DEVICE,activeCourtDevice,courtDeviceFor,storeCourtDevice,storedCourtDevice} from './court-device.ts';
import type {CourtDevice} from './court-device.ts';
import {getState} from '../../store/index.ts';
import * as KSMEngine from '../../engine/index.ts';
import {KSM_CLOUD_OUTBOX_KEY,localChangesPending} from '../sync/sync-state-and-rebase.ts';
import {ksmPendingRestoreMark} from '../sync/undo-regenerate.ts';
import {ksmAccountCacheTournament,ksmAccountFetchTournament} from '../links/friendly-links.ts';
import {ksmIsExplicitSpectatorUrl,ksmLinkParams} from '../links/path-urls.ts';
import {KSM_STAFF_TOURNAMENT,KSM_V316_STAFF_SESSION,initializeCloudRoleFromUrl,installRoleBanner,isReadOnlySession,ksmAccountExpire,ksmAccountHeaders,ksmAccountLoad,ksmAccountReadLibrary,ksmAccountRenderLibrary,ksmAccountSetRole,ksmAccountSocketUrl,ksmAccountToggleStaff,ksmAccountWriteLibrary,paintHomeTournamentLibrary,v316StaffPassword} from '../session/staff-session-and-library.ts';
import {ksmAccountCreate,ksmAccountFailedStartup,ksmShowLibrary,setKsmStartupHasCache,setKsmStartupLoadFailed} from '../session/tournament-switcher.ts';
import {ksmGrandChampionsForStaff} from '../registration/grand-champion.ts';
import {disconnectCloudSocket,ksmAccountConnect,ksmAccountFileAsNew,ksmCloudSocket,ksmConfirmedMutationVersion,ksmLocalMutationVersion,ksmOutboxMutationVersion,mergeQueuedStaffWork,showKsmToast} from '../sync/cloud-realtime-save-and-load.ts';
import {navigateTo} from '../navigation.ts';
import {cloudSession,ksmSessionRole,ksmSetting,readOutbox,saveNow,tournamentPayload,writeOutbox} from '../sync/cloud-session-and-autosave.ts';
// Auth0 accounts in the legacy app (step 3d of #136, from app/js/54-auth0-access.js). Its load-time side effects
// (the auth-ready promise, window.ksmAuthBridge) are initAuth0Access(), which app/js/54-auth0-access.js runs where
// this file used to load; that file also keeps the account rules of the app/js functions that have not moved
// (ksmCanDeleteTournament, ksmCanManageLibraryTournament, ksmDecorateLibraryInput) and the ready-UI reveal.
//
// Until step 3d this file replaced functions of earlier files at load (`var ksmAccountX=X; X=function(){...}`).
// Those functions and their originals are all modules now, so each X below is the final function and calls its
// original under the ksmAccountX name it had here. No call reached an original between its file and this one
// (34-bootstrap.js only calls initializeCloudRoleFromUrl(), which awaits before anything else), and with no account
// (ksmAccount.enabled false, as until the account module runs) every X below does what its original did.
// The SDK lives in the module bundle. This bridge keeps legacy scoring on its existing staff /
// spectator model; the server alone decides whether an account has tournament access.
export const ksmAccount={enabled:false,token:'',role:'spectator',globalRole:'spectator',tournamentId:'',email:'',passwordFallback:true};
/** Resolved by the account module (window.ksmResolveAuthReady); created by initAuth0Access(). */
export let ksmAuthReady:Promise<void>;
export function ksmUsesAccountAuth(){return ksmAccount.enabled}
// #261: tournament files (Download, Load and the Library's server copy) are an admin tool where sign-in is on. Without
// sign-in there is no admin role, so staff keep them. Not for the copy the app makes
// itself before a regenerate. The same data still reaches every device that runs the event.
export function ksmCanUseTournamentFiles(){return !ksmAccount.enabled||(!activeCourtDevice()&&ksmAccount.globalRole==='admin'&&!!ksmAccount.token&&!ksmLibraryAuthInvalid)}
/** The same, with the reason shown when it is refused. */
export function ksmRequireTournamentFiles(){
  if(ksmCanUseTournamentFiles())return true;
  alert('Only an admin can download or load tournament files.');return false;
}
export function ksmReadHeaders(){const device=activeCourtDevice();if(device)return {'x-ksm-device-key':device.key};return typeof ksmAccount!=='undefined'&&ksmAccount.enabled&&ksmAccount.token?{authorization:`Bearer ${ksmAccount.token}`}:{}}
function ksmAccountCanEdit(){
  if(activeCourtDevice())return true;
  const params=ksmLinkParams();
  if(params.get('view')==='tv'||params.get('role')==='spectator'||params.has('spectator')||ksmIsExplicitSpectatorUrl())return false;
  return !ksmLibraryAuthInvalid&&!!ksmAccount.token&&(ksmAccount.globalRole==='admin'||(['owner','director'].includes(ksmAccount.role)&&ksmAccount.tournamentId===cloudSession.tournamentId));
}
function ksmAccountChanged(){
  document.body.classList.toggle('ksm-account-signed-in',!!ksmAccount.email);
  document.body.classList.toggle('ksm-account-enabled',ksmAccount.enabled);
  setSessionRole(v316StaffPassword()?'staff':'spectator');
  window.dispatchEvent(new CustomEvent('ksm:account'));
}
// The pairing this tab works with. Another tab of the tablet can end it (localStorage is shared): initAuth0Access()'s
// storage listener then ends it here too, with this tab's own unsent work.
let ksmTabDevice:CourtDevice|null=null;
export function setSessionRole(role){
  const device=activeCourtDevice();ksmTabDevice=device;
  document.body.classList.toggle('ksm-court-device',!!device);
  if(device)document.body.dataset.courtDevice=device.court;else delete document.body.dataset.courtDevice;
  document.body.classList.toggle('ksm-no-tournament-files',!ksmCanUseTournamentFiles());
  ksmAccountSetRole(ksmAccountCanEdit()?'staff':ksmAccount.enabled&&!ksmAccount.passwordFallback?'spectator':role);
  window.dispatchEvent(new CustomEvent('ksm:account'));
}
export function toggleStaffSession(){
  if(activeCourtDevice())return;
  if(ksmAccountCanEdit()){((document.querySelector('[data-testid=auth0-sign-in]')) as HTMLElement|null)?.click();return}
  if(ksmAccount.enabled&&!ksmAccount.passwordFallback){((document.querySelector('[data-testid=auth0-sign-in]')) as HTMLElement|null)?.click();return}
  return ksmAccountToggleStaff();
}
export function cloudHeaders(){const headers:any=ksmAccountHeaders();const device=activeCourtDevice();if(device){delete headers['x-ksm-session-key'];headers['x-ksm-device-key']=device.key;return headers}if(ksmAccount.enabled&&ksmAccount.token)headers.authorization=`Bearer ${ksmAccount.token}`;return headers}
export function cloudSocketUrl(id){const url=new URL(ksmAccountSocketUrl(id));const device=courtDeviceFor(id);if(device){url.searchParams.delete('key');url.searchParams.set('device_key',device.key);url.searchParams.set('name',device.name);return url.toString()}if(ksmAccount.enabled&&ksmAccount.token){url.searchParams.delete('key');url.searchParams.set('access_token',ksmAccount.token)}return url.toString()}
export async function loadTournamentFromCloud(id,options={}){
  await ksmAuthReady;
  if(window.ksmRefreshAccount)await window.ksmRefreshAccount(id);
  const device=courtDeviceFor(id);if(device)options={...options,court:device.court};
  let record;
  try{record=await ksmAccountLoad(id,options);document.getElementById('startupLoadFailure')?.remove()}catch(error){if(error?.code==='tournament-private')ksmKeepFailedStartup(error);throw error}
  window.dispatchEvent(new CustomEvent('ksm:account'));
  return record;
}
export function connectCloudSocket(){
  ksmAccountConnect();
  const socket=(ksmCloudSocket as any),id=cloudSession.tournamentId;
  if(!ksmAccount.enabled||!socket||socket.ksmPrivacyListener)return;
  socket.ksmPrivacyListener=true;
  socket.addEventListener('close',event=>{
    // A refused handshake says nothing to the page, so a tablet asks whether it is still paired.
    if(id===cloudSession.tournamentId&&activeCourtDevice()){void ksmCheckCourtDevice();return}
    if(!['Visibility changed','Access changed'].includes(event.reason)||id!==cloudSession.tournamentId)return;
    ksmPrivateFetch(id).catch(error=>{if(id===cloudSession.tournamentId&&error?.code==='tournament-private')ksmKeepFailedStartup(error)});
  });
}
export async function ksmCreateTournament(){
  await ksmAuthReady;
  if(ksmAccount.enabled&&(!['admin','creator'].includes(ksmAccount.globalRole)||ksmLibraryAuthInvalid)){alert('Sign in as an Admin or Creator to create a tournament.');return}
  const result=await ksmAccountCreate();
  if(ksmAccount.enabled&&cloudSession.tournamentId){await window.ksmRefreshAccount?.(cloudSession.tournamentId);window.ksmAuthBridge.refreshUi()}
  return result;
}
export async function loadTournamentFileAsNew(){
  if(!ksmRequireTournamentFiles())return;
  const result=await ksmAccountFileAsNew();
  if(ksmAccount.enabled&&cloudSession.tournamentId){await window.ksmRefreshAccount?.(cloudSession.tournamentId);window.ksmAuthBridge.refreshUi()}
  return result;
}
// The library this account may see (/api/tournaments) and whether the server rejected its sign-in. Assigned only
// here; app/js/54-auth0-access.js reads them.
export let ksmVisibleLibrary=[],ksmLibraryAuthInvalid=false;
export function readTournamentLibrary(){return ksmAccount.enabled?ksmVisibleLibrary:ksmAccountReadLibrary()}
export function writeTournamentLibrary(list){if(!ksmAccount.enabled)return ksmAccountWriteLibrary(list)}
export async function renderHomeTournamentLibrary(){
  if(!ksmAccount.enabled)return ksmAccountRenderLibrary();
  const token=ksmAccount.token;
  paintHomeTournamentLibrary([], 'Loading tournaments…');
  try{
    const response=await fetch('/api/tournaments',{headers:token?{authorization:`Bearer ${token}`}:{},cache:'no-store'});
    if(!response.ok)throw new Error('Unable to load tournaments.');
    const list=await response.json();
    if(token!==ksmAccount.token)return;
    const wasInvalid=ksmLibraryAuthInvalid;
    ksmLibraryAuthInvalid=response.headers.get('x-ksm-auth')==='invalid';
    if(ksmLibraryAuthInvalid)window.dispatchEvent(new CustomEvent('ksm:library-auth-invalid'));
    if(wasInvalid!==ksmLibraryAuthInvalid)ksmAccountChanged();
    ksmVisibleLibrary=list;paintHomeTournamentLibrary(list,'No tournaments available.');
  }catch(_){paintHomeTournamentLibrary([],'Unable to load tournaments. Check your connection.');}
}
export async function ksmFetchTournament(id){await ksmAuthReady;if(!ksmAccount.enabled)return ksmAccountFetchTournament(id);return ksmPrivateFetch(id)}
async function ksmPrivateFetch(id){
  const device=courtDeviceFor(id);
  if(!navigator.onLine){const cached=JSON.parse(localStorage.getItem('ksm.tournament.record:'+id)||'null');if(cached?.isPublic===true||(cached&&device))return new Response(JSON.stringify(cached),{headers:{'content-type':'application/json'}});throw new Error('No public offline copy of this tournament is available');}
  const headers=device?{'x-ksm-device-key':device.key}:ksmAccount.token?{authorization:`Bearer ${ksmAccount.token}`}:{...cloudHeaders()};
  const response=await fetch(`/api/tournaments/${encodeURIComponent(id)}`,{headers,cache:'no-store'});
  if(device&&response.status===401){ksmForgetCourtDevice();return ksmPrivateFetch(id)}
  // A TV or spectator tab of a paired tablet is refused too, but the copy is the tablet's.
  if(response.status===403){if(storedCourtDevice()?.tournamentId!==id)localStorage.removeItem('ksm.tournament.record:'+id);throw Object.assign(new Error('Tournament not viewable (403)'),{code:'tournament-private'});}
  return response;
}
// A paired tablet keeps its tournament's copy also when it is private, so it can reload without internet; the copy goes with the pairing.
export function ksmCacheTournament(record){if(courtDeviceFor(record.tournamentId))return ksmAccountCacheTournament(record);if(record.isPublic===false){if(storedCourtDevice()?.tournamentId!==record.tournamentId)localStorage.removeItem('ksm.tournament.record:'+record.tournamentId);return}if(ksmAccount.enabled&&record.isPublic!==true)return;return ksmAccountCacheTournament(record)}
export function ksmKeepFailedStartup(error){
  if(error?.code!=='tournament-private')return ksmAccountFailedStartup(error);
  setKsmStartupLoadFailed(true);setKsmStartupHasCache(false);disconnectCloudSocket();
  ksmAccount.role='spectator';ksmAccount.globalRole='spectator';ksmAccount.passwordFallback=false;setSessionRole('spectator');
  document.body.classList.remove('ksm-home','ksm-tv');
  document.querySelectorAll('main section.view').forEach(el=>el.classList.add('hidden'));
  document.getElementById('startupLoadFailure')?.remove();
  const notice=document.createElement('div');notice.id='startupLoadFailure';notice.className='card';notice.setAttribute('role','status');notice.dataset.testid='tournament-not-viewable';
  const title=document.createElement('h1');title.textContent='Tournament not viewable';
  const text=document.createElement('p');text.textContent=ksmAccount.email?'This tournament is private. Your account does not have access. Ask an admin to appoint you as a director.':'This tournament is private. Sign in with an account that can manage it.';
  const login=document.createElement('button');login.textContent=ksmAccount.email?'Switch account':'Sign in';login.onclick=()=>window.dispatchEvent(new CustomEvent('ksm:sign-in'));
  const tablet=document.createElement('button');tablet.className='secondary';tablet.textContent='Set up a court tablet';tablet.onclick=()=>window.dispatchEvent(new CustomEvent('ksm:pair-tablet'));
  const back=document.createElement('button');back.textContent='Tournament Library';back.onclick=()=>ksmShowLibrary();
  notice.append(title,text,login,tablet,back);document.querySelector('main').prepend(notice);return true;
}
// The pairing ended (removed by the director, the event is over, or "Stop using"): this device is a spectator again.
// Scores it could not send stay queued as staff work and go out when it is paired with this tournament again.
function ksmForgetCourtDevice(payload?,message?){
  const device=ksmTabDevice||storedCourtDevice();if(!device)return;
  const here=device.tournamentId===cloudSession.tournamentId;
  // The queue can be a moment behind the screen: what was scored since then is queued with it, not lost.
  if(here&&ksmLocalMutationVersion>Math.max(ksmConfirmedMutationVersion,ksmOutboxMutationVersion))writeOutbox(tournamentPayload(),'Court tablet removed');
  else if(here&&payload&&!readOutbox())writeOutbox(payload,'Court tablet removed');
  if(storedCourtDevice()?.key===device.key)storeCourtDevice(null);
  if(storedCourtDevice()?.tournamentId!==device.tournamentId)localStorage.removeItem('ksm.tournament.record:'+device.tournamentId);
  if(!here)return;
  ksmAccountChanged();installRoleBanner(ksmSessionRole);
  showKsmToast(message||`This tablet is no longer connected to its court. Ask the director for a new code.${readOutbox()?' Scores that were not sent are kept on it.':''}`,8000,true);
}
/** The same, then what a visitor sees: a public tournament's Overview, or that the tournament is private. */
function ksmEndCourtDevice(payload?){
  const id=cloudSession.tournamentId;
  ksmForgetCourtDevice(payload);disconnectCloudSocket();connectCloudSocket();
  ksmPrivateFetch(id).then(()=>{if(id===cloudSession.tournamentId)navigateTo('director')},error=>{if(id===cloudSession.tournamentId&&error?.code==='tournament-private')ksmKeepFailedStartup(error)});
}
let ksmDeviceCheck:Promise<void>|null=null;
/** Asks the server whether this tablet is still paired. Being offline or a server error changes nothing. */
export function ksmCheckCourtDevice(){
  const device=activeCourtDevice();if(!device||!navigator.onLine)return Promise.resolve();
  return ksmDeviceCheck||=(async()=>{
    try{
      const response=await fetch(`/api/tournaments/${encodeURIComponent(device.tournamentId)}/court-device`,{headers:{'x-ksm-device-key':device.key},cache:'no-store'});
      if(storedCourtDevice()?.key!==device.key)return;
      if(response.ok){const body=await response.json();if(body.expiresAt)storeCourtDevice({...device,expiresAt:body.expiresAt});return}
      if(response.status!==401)return;
      ksmEndCourtDevice();
    }catch(_){/* The next close or save asks again. */}
    finally{ksmDeviceCheck=null}
  })();
}
/** Another tab paired this tablet, or ended its pairing. */
function ksmCourtDeviceChangedElsewhere(){
  const next=activeCourtDevice();
  if(next?.key===ksmTabDevice?.key)return;
  if(!next){ksmEndCourtDevice();return}
  // A tab with this tournament open becomes the tablet too. What it has not sent is queued first.
  if(!isReadOnlySession()&&ksmLocalMutationVersion>Math.max(ksmConfirmedMutationVersion,ksmOutboxMutationVersion))writeOutbox(tournamentPayload(),'Court tablet paired');
  location.reload();
}
/** A new draw that is not sent yet needs the account that made it: the server refuses it from a tablet. */
function ksmUnsentRegenerate(){
  const parse=(value:string|null)=>{try{return JSON.parse(value||'null')}catch(_){return null}};
  return Object.keys(localStorage).some(key=>key.startsWith(KSM_CLOUD_OUTBOX_KEY)&&parse(localStorage.getItem(key))?.restorePoint==='regenerate')||!!ksmPendingRestoreMark();
}
/** "Stop using this tablet": refused while scores are not sent. Returns the reason, or ''. */
async function ksmLeaveCourtDevice(){
  const device=activeCourtDevice();if(!device)return '';
  if(localChangesPending()&&navigator.onLine){
    await saveNow();
    for(let i=0;i<40&&localChangesPending();i++)await new Promise(done=>setTimeout(done,200));
  }
  if(localChangesPending())return 'This tablet has scores that are not sent yet. Wait until they are saved.';
  try{
    const response=await fetch(`/api/tournaments/${encodeURIComponent(device.tournamentId)}/court-device`,{method:'DELETE',headers:{'x-ksm-device-key':device.key}});
    if(!response.ok&&response.status!==401&&response.status!==410)return 'Could not disconnect this tablet. Try again.';
  }catch(_){return 'Connect to the internet to disconnect this tablet.'}
  disconnectCloudSocket();storeCourtDevice(null);localStorage.removeItem('ksm.tournament.record:'+device.tournamentId);location.assign('/');return '';
}
export function ksmExpireStaffSession(payload?){
  if(activeCourtDevice()){ksmEndCourtDevice(payload);return}
  if(ksmAccountCanEdit()){
    if(payload)writeOutbox(payload,'Sign-in expired');
    ksmAccount.token='';ksmAccount.role='spectator';ksmAccount.globalRole='spectator';
    ksmAccountChanged();disconnectCloudSocket();connectCloudSocket();
    showKsmToast('Sign in again to send your saved changes.',4000,true);return;
  }
  return ksmAccountExpire(payload);
}
export function ksmRevealReadyUi(){document.documentElement.classList.add('ksm-ui-ready')}
// Load-time side effects (the auth-ready promise and its resolver on window, the bridge the account module uses),
// run from app/js where this file was loaded.
export function initAuth0Access(){
window.addEventListener('storage',event=>{if(event.key===KSM_COURT_DEVICE||event.key===null)ksmCourtDeviceChangedElsewhere()});
ksmAuthReady=new Promise<void>(resolve=>{window.ksmResolveAuthReady=resolve as ()=>void});
window.ksmAuthBridge={
  state:()=>ksmAccount,
  tournament:()=>cloudSession.tournamentId||'',
  name:()=>ksmSetting('tName')||'Tournament',
  update:patch=>{const previous=ksmAccount.token,wasEnabled=ksmAccount.enabled;Object.assign(ksmAccount,patch);ksmAccountChanged();if(previous!==ksmAccount.token||wasEnabled!==ksmAccount.enabled){ksmVisibleLibrary=[];if(document.body.classList.contains('ksm-home'))renderHomeTournamentLibrary()}},
  library:()=>renderHomeTournamentLibrary(),
  restore:()=>initializeCloudRoleFromUrl(),
  reconnect:()=>{disconnectCloudSocket();connectCloudSocket()},
  refreshUi:()=>{if(!isReadOnlySession()){mergeQueuedStaffWork();ksmGrandChampionsForStaff()}installRoleBanner(ksmSessionRole)},
  clearStaff:()=>{sessionStorage.removeItem(KSM_V316_STAFF_SESSION);sessionStorage.removeItem(KSM_STAFF_TOURNAMENT)},
  headers:()=>cloudHeaders(),
  courts:()=>KSMEngine.activeCourts(getState().tournament.settings).map(id=>({id,name:KSMEngine.courtName(id,getState().tournament.settings)})),
  device:()=>{const device=activeCourtDevice();return device&&{court:device.court,name:KSMEngine.courtName(device.court,getState().tournament.settings),expiresAt:device.expiresAt}},
  pair:(device:CourtDevice)=>{const before=storedCourtDevice();if(before&&before.tournamentId!==device.tournamentId)localStorage.removeItem('ksm.tournament.record:'+before.tournamentId);storeCourtDevice(device);location.assign(`/t/${encodeURIComponent(device.tournamentId)}/court/${device.court.toLowerCase()}`)},
  pairRefusal:()=>ksmUnsentRegenerate()?'This browser has a new draw that is not saved yet. Sign in and save it first, or use another device.':'',
  checkDevice:()=>ksmCheckCourtDevice(),
  leaveDevice:()=>ksmLeaveCourtDevice()
};
}
