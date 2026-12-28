// A court tablet (#68): this device was paired with one court by a director's code and uses its own key instead of an
// account. The key is kept in localStorage, so the tablet stays paired after a reload or a closed tab. The server
// decides whether the key still works (src-worker.ts, 'courtDevices'); this module only knows the pairing and keeps
// the screen on its court. A TV or an explicit spectator link on the same device is not the tablet.
import {ksmAccount} from './auth0-access.ts';
import {ksmIsExplicitSpectatorUrl,ksmLinkParams} from '../links/path-urls.ts';
import {cloudSession} from '../sync/cloud-session-and-autosave.ts';

export const KSM_COURT_DEVICE='ksm.court-device.v1';
export type CourtDevice={key:string,id:string,tournamentId:string,court:'A'|'B'|'C',name:string,expiresAt:string};
export function storedCourtDevice():CourtDevice|null{
  try{const d=JSON.parse(localStorage.getItem(KSM_COURT_DEVICE)||'null');return d&&typeof d.key==='string'&&d.tournamentId&&['A','B','C'].includes(d.court)?d:null}catch(_){return null}
}
export function storeCourtDevice(device:CourtDevice|null){
  if(device)localStorage.setItem(KSM_COURT_DEVICE,JSON.stringify(device));else localStorage.removeItem(KSM_COURT_DEVICE);
}
/** The pairing this page uses for tournament `id`, or null. */
export function courtDeviceFor(id?:string|null):CourtDevice|null{
  if(!ksmAccount.enabled||!id||document.body.classList.contains('ksm-tv')||ksmIsExplicitSpectatorUrl())return null;
  const device=storedCourtDevice();
  if(!device||device.tournamentId!==id)return null;
  const params=ksmLinkParams();
  return params.get('view')==='tv'||params.get('role')==='spectator'||params.has('spectator')?null:device;
}
export function activeCourtDevice():CourtDevice|null{return courtDeviceFor(cloudSession?.tournamentId)}
/** The court a paired tablet must show instead of screen `view`, or null when it may show it. */
export function courtDeviceKeeps(view?:string):CourtDevice['court']|null{
  return ['score','tv','home'].includes(String(view))?null:activeCourtDevice()?.court||null;
}
