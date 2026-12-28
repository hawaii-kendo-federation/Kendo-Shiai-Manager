import { Auth0Client } from '@auth0/auth0-spa-js';
import { tabSessionCache } from './auth-session-cache.ts';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { PeopleAccess, TournamentAccess } from './access-ui.tsx';
import { CourtTabletMenu, CourtTablets, PairTablet, type PairedDevice, type TabletCourt, type TabletView } from './court-tablets.tsx';
import { mountIsland } from '../../shared/lib/island.tsx';

type Account = { enabled: boolean; token: string; role: string; globalRole: string; tournamentId: string; email: string; passwordFallback: boolean };
type Bridge = { state(): Account; tournament(): string; name(): string; update(patch: Partial<Account>): void; reconnect(): void; refreshUi(): void; headers(): Record<string,string>; clearStaff(): void; restore(): Promise<unknown>; library(): Promise<unknown>; courts(): TabletCourt[]; device(): TabletView | null; pair(device: PairedDevice): void; pairRefusal(): string; checkDevice(): Promise<void>; leaveDevice(): Promise<string> };
const w = window as unknown as { ksmAuthBridge: Bridge; ksmResolveAuthReady(): void; ksmRefreshAccount?: (id?: string) => Promise<void> };
const bridge = w.ksmAuthBridge;
let sdk: Auth0Client | undefined;
let snapshot = { ...bridge.state() };
let message = '';
// Signed in with a password account whose email is not confirmed yet: the server refuses its token.
let unconfirmed = false;
const listeners = new Set<() => void>();
function publish() {
  snapshot = { ...bridge.state() };
  (window as unknown as { ksmAuthMessage: string }).ksmAuthMessage = message;
  window.dispatchEvent(new CustomEvent('ksm:auth-message'));
  listeners.forEach(fn => fn());
}
window.addEventListener('ksm:account', publish);
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
class AccessDenied extends Error {}
async function authFetch(url: string, init: RequestInit = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timeout); }
}
async function refresh(id = bridge.tournament()): Promise<void> {
  if (!sdk || (!bridge.state().email && !(await sdk.isAuthenticated()))) return;
  // Only a new token says that the email was confirmed since the last one.
  const token = await sdk.getTokenSilently({ timeoutInSeconds: 10, cacheMode: unconfirmed ? 'off' : 'on' });
  const headers = { authorization: `Bearer ${token}` };
  const me = await authFetch('/api/auth/me', { headers, cache: 'no-store' });
  if (me.status === 401) {
    const user = await sdk.getUser(), askedAgain = unconfirmed;
    unconfirmed = user?.email_verified === false;
    // The token can be from before the email was confirmed (a reload in the same tab): ask once for a new one.
    if (unconfirmed && !askedAgain) return refresh(id);
    if (unconfirmed) throw new AccessDenied(`Confirm your email first: open the link we sent to ${user?.email || 'your address'}, then come back here. It can be in the spam folder.`);
  }
  if (!me.ok) throw new (me.status === 401 || me.status === 403 ? AccessDenied : Error)('Sign-in could not be verified.');
  const account = await me.json() as { email: string; role: string };
  const access = id ? await authFetch(`/api/tournaments/${encodeURIComponent(id)}/access`, { headers, cache: 'no-store' }) : null;
  if (access && !access.ok) throw new (access.status === 401 || access.status === 403 ? AccessDenied : Error)('Tournament access could not be verified.');
  const permission = access ? await access.json() as { role: string; passwordFallback: boolean } : { role: account.role, passwordFallback: true };
  // A request begun for A must never grant access while B is displayed.
  bridge.update({ token, globalRole: account.role, email: account.email, role: permission.role, tournamentId: id, passwordFallback: permission.passwordFallback });
  unconfirmed = false;
}
w.ksmRefreshAccount = async id => {
  const before = { ...bridge.state() };
  try { await refresh(id); message = ''; }
  catch (error) {
    const code = (error as { error?: string }).error;
    const denied = error instanceof AccessDenied || ['login_required', 'consent_required'].includes(code || '');
    if (denied) bridge.update({ token: '', role: 'spectator', globalRole: 'spectator' });
    // Without internet the reason somebody is not signed in yet stays on the screen.
    message = denied ? (error as Error).message : unconfirmed ? message : '';
  }
  const after = bridge.state();
  if (before.token !== after.token || before.role !== after.role || before.globalRole !== after.globalRole) bridge.reconnect();
  publish();
};
async function login() {
  if (!sdk) { location.reload(); return; }
  try {
    await sdk?.loginWithRedirect({ appState: { returnTo: location.pathname + location.search }, authorizationParams: { redirect_uri: `${location.origin}/`, prompt: 'select_account' } });
  } catch (error) { message = (error as Error).message; publish(); }
}
async function logout() {
  bridge.clearStaff();
  bridge.update({ token: '', role: 'spectator', globalRole: 'spectator', email: '' });
  bridge.reconnect();
  await sdk?.logout({ logoutParams: { returnTo: `${location.origin}/` } });
}
const openPeople = () => window.dispatchEvent(new CustomEvent('ksm:people'));
function accountRole(account: Account) {
  if (account.globalRole === 'admin') return 'admin';
  if (!document.body.classList.contains('ksm-home') && ['owner','director'].includes(account.role) && account.tournamentId === bridge.tournament()) return account.role;
  return account.globalRole === 'creator' ? 'creator' : '';
}
function AuthControls() {
  const account = useSyncExternalStore(subscribe, () => snapshot);
  if (!account.enabled) return null;
  const device = bridge.device();
  if (device) return <CourtTabletMenu device={device} tournament={bridge.name()} leave={() => bridge.leaveDevice()} />;
  return <>{account.email ? <details className="ksm-account-menu"><summary>Account</summary><div className="ksm-account-panel"><strong>{account.email}</strong><span>{accountRole(account) ? accountRole(account).charAt(0).toUpperCase()+accountRole(account).slice(1) : 'Spectator'}</span><a href="/">Tournament Library</a>{account.globalRole === 'admin' && <button type="button" onClick={openPeople}>People &amp; access</button>}<button type="button" className="secondary" data-testid="auth0-sign-in" onClick={() => { void logout(); }}>Sign out</button></div></details> : <button type="button" className="secondary" data-testid="auth0-sign-in" onClick={() => { void login(); }}>Sign in</button>}{message && <span role="status">{message}</span>}</>;
}
function RoleStrip() {
  const account = useSyncExternalStore(subscribe, () => snapshot);
  const role = accountRole(account);
  const device = account.enabled && !document.body.classList.contains('ksm-home') ? bridge.device() : null;
  if (device) return <div className={`ksm-role-strip ksm-role-court-${device.court.toLowerCase()}`} data-testid="court-device-role" role="status">{`◆ ${device.name.toUpperCase()} · SCORING`}</div>;
  if (!account.enabled || !account.token || !role || document.body.classList.contains('ksm-tv') || document.body.classList.contains('ksm-spectator') && !!bridge.tournament()) return null;
  return <div className={`ksm-role-strip ksm-role-${['owner','director'].includes(role)?'director':'admin'}`} data-testid="account-role" role="status">{`◆ ${role.charAt(0).toUpperCase()+role.slice(1)}${['owner','director'].includes(role) ? ' · '+bridge.name() : ''}`}</div>;
}
function AccessPanel() {
  const account = useSyncExternalStore(subscribe, () => snapshot);
  const id = bridge.tournament();
  const role = account.globalRole === 'admin' ? 'admin' : account.tournamentId === id ? account.role : '';
  if (!account.enabled || !account.token || !id || !['admin','owner','director'].includes(role)) return null;
  return <TournamentAccess key={`${id}-${account.token}-${role}`} id={id} token={account.token} role={role} refresh={async()=>{await w.ksmRefreshAccount?.();await bridge.library();bridge.refreshUi()}} />;
}
function TabletsPanel() {
  const account = useSyncExternalStore(subscribe, () => snapshot);
  const id = bridge.tournament();
  const manage = account.globalRole === 'admin' || ['owner','director'].includes(account.role) && account.tournamentId === id;
  if (!account.enabled || !account.token || !id || !manage || bridge.device()) return null;
  return <CourtTablets key={id} id={id} token={account.token} courts={() => bridge.courts()} />;
}
function PeopleHost() {
  const account = useSyncExternalStore(subscribe, () => snapshot);
  const [open,setOpen] = useState(false);
  useEffect(()=>{const show=()=>setOpen(true);window.addEventListener('ksm:people',show);return()=>window.removeEventListener('ksm:people',show)},[]);
  useEffect(()=>{if(account.globalRole !== 'admin')setOpen(false)},[account.globalRole]);
  if (!open || account.globalRole !== 'admin' || !account.token) return null;
  return <PeopleAccess key={account.token} token={account.token} onClose={()=>setOpen(false)} onChange={async()=>{await w.ksmRefreshAccount?.();await bridge.library()}} />;
}
function Visibility() {
  const account = useSyncExternalStore(subscribe, () => snapshot);
  const id = bridge.tournament();
  const manage = account.globalRole === 'admin' || ['owner','director'].includes(account.role) && account.tournamentId === id;
  const [isPublic, setPublic] = useState<boolean | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true; setPublic(null);
    if (manage && id && account.token) void fetch(`/api/tournaments/${encodeURIComponent(id)}/visibility`, { headers: { authorization: `Bearer ${account.token}` } }).then(async response => {
      if (!response.ok) throw new Error('Unable to read visibility');
      const body = await response.json() as { isPublic: boolean }; if (active) setPublic(body.isPublic);
    }).catch(e => { if (active) setError((e as Error).message); });
    return () => { active = false; };
  }, [manage, id, account.token]);
  if (!manage || !id || !account.token) return null;
  async function change(value: boolean) {
    const previous = isPublic;
    setPublic(value); setBusy(true); setError('');
    try {
      const response = await fetch(`/api/tournaments/${encodeURIComponent(id)}/visibility`, { method: 'PUT', headers: { 'content-type':'application/json', authorization: `Bearer ${account.token}` }, body: JSON.stringify({ isPublic:value }) });
      if (!response.ok) throw new Error('Unable to update visibility');
      if (id === bridge.tournament()) setPublic(value);
      await bridge.library(); bridge.reconnect();
    } catch (e) { setPublic(previous); setError((e as Error).message); } finally { setBusy(false); }
  }
  return <section className="ksm-visibility" data-testid="tournament-visibility"><h4>Public listing</h4>
    <label><input type="checkbox" checked={isPublic === true} disabled={isPublic === null || busy} onChange={e => { void change(e.target.checked); }} /> Show this tournament publicly</label>
    <p>{isPublic ? 'Anyone can find this tournament and watch without signing in.' : 'Private: only admins, owners and directors can view or manage this tournament.'}</p>
    <p>The OBS overlay and TV links only work while the tournament is public.</p>
    {error && <p role="alert">{error}</p>}
  </section>;
}
window.addEventListener('ksm:library-auth-invalid', () => { message='Sign in again'; publish(); });
window.addEventListener('ksm:sign-in', () => { void login(); });
window.addEventListener('ksm:sign-out', () => { void logout(); });
function mountAccountUi() {
// Separate islands leave the existing status and Setup markup intact when disabled.
const controls = document.createElement('span'); controls.className = 'ksm-auth-controls';
const status = document.querySelector('.cloud-status-wrap');
if (status) { const group = document.createElement('div'); group.className = 'ksm-account-status'; status.before(group); group.append(controls, status); }
mountIsland(controls, <AuthControls />);
const strip = document.createElement('div'); strip.className = 'ksm-role-host';
document.querySelector('header.ksm-topbar')?.before(strip);
mountIsland(strip, <RoleStrip />);
const management = document.createElement('div');
document.querySelector('#setup-tournament-actions .setup-tournament-actions > div')?.append(management);
mountIsland(management, <><Visibility /><AccessPanel /><TabletsPanel /></>);
const people = document.createElement('div');document.body.append(people);mountIsland(people,<><PeopleHost /><PairTablet pair={device => bridge.pair(device)} refusal={() => bridge.pairRefusal()} /></>);
// Explicit TV/spectator navigation and tournament renames must repaint the strip as well.
new MutationObserver(publish).observe(document.body, { attributes: true, attributeFilter: ['class'] });
document.getElementById('tName')?.addEventListener('input', publish);
}
// Loads the page's tournament again. A private one this account cannot see already shows its own notice.
async function restore() {
  try { await bridge.restore(); }
  catch (error) { if ((error as { code?: string }).code !== 'tournament-private') throw error; }
}
async function initialize() {
  const startupTimer = window.setTimeout(() => {
    bridge.update({ enabled: true, passwordFallback: false });
    message = 'Sign-in is taking longer than expected. Check your connection or retry sign-in.';
    publish(); bridge.refreshUi();
    document.documentElement.classList.add('ksm-ui-ready');
  }, 3000);
  try {
    // A known standalone tab can reopen its public snapshots without a config round-trip.
    if (!navigator.onLine && sessionStorage.getItem('ksm.auth.configured') === 'false') return;
    const response = await authFetch('/api/auth/config', { cache: 'no-store' }, 5000);
    if (!response.ok) throw new Error('Sign-in configuration unavailable');
    const config = await response.json() as { enabled: boolean; domain: string; audience: string; clientId: string };
    try { sessionStorage.setItem('ksm.auth.configured', String(config.enabled)); } catch (_) { /* Optional offline hint. */ }
    if (!config.enabled) { if (bridge.state().enabled) bridge.update({ enabled: false }); return; }
    mountAccountUi();
    bridge.update({ enabled: true });
    void bridge.library();
    sdk = new Auth0Client({ domain: config.domain, clientId: config.clientId, cache: tabSessionCache(`${config.domain}|${config.clientId}|${config.audience}`), useRefreshTokens: true, useRefreshTokensFallback: true, authorizeTimeoutInSeconds: 8, httpTimeoutInSeconds: 8, authorizationParams: { audience: config.audience, scope: 'openid profile email offline_access', redirect_uri: `${location.origin}/` } });
    const params = new URLSearchParams(location.search);
    if (params.has('state') && (params.has('code') || params.has('error'))) {
      const result = await sdk.handleRedirectCallback<{ returnTo?: string }>();
      const target = result.appState?.returnTo || '/';
      // Only relative same-origin paths saved by this app may become the return address.
      history.replaceState(null, '', target.startsWith('/') && !target.startsWith('//') && !target.includes('\\') ? target : '/');
      w.ksmResolveAuthReady();
      await w.ksmRefreshAccount?.();
      await restore();
    }
    if (!(await sdk.isAuthenticated())) { try { await sdk.getTokenSilently({ timeoutInSeconds: 10 }); } catch (_) { /* No Auth0 session yet. */ } }
    if (await sdk.isAuthenticated()) await w.ksmRefreshAccount?.();
    await bridge.library();
    bridge.refreshUi(); bridge.reconnect(); void bridge.checkDevice();
    setInterval(() => { if (bridge.state().email) void w.ksmRefreshAccount?.().then(() => bridge.refreshUi()); }, 30000);
    document.addEventListener('visibilitychange', () => { if (unconfirmed && document.visibilityState === 'visible') void w.ksmRefreshAccount?.().then(async () => { if (!unconfirmed) { await restore(); await bridge.library(); bridge.refreshUi(); bridge.reconnect(); } }); });
    window.addEventListener('online', () => { void w.ksmRefreshAccount?.().then(() => bridge.reconnect()); });
  } catch (error) {
    if (!sdk) {
      bridge.update({ enabled: true, passwordFallback: false });
      // A paired court tablet (#68) started without internet works on its saved copy and still names its court.
      if (localStorage.getItem('ksm.court-device.v1')) mountAccountUi();
      bridge.refreshUi();
    }
    message = (error as Error).message;
    const url = new URL(location.href);
    if (url.searchParams.has('state') && (url.searchParams.has('code') || url.searchParams.has('error'))) {
      for (const key of ['state', 'code', 'error', 'error_description', 'iss']) url.searchParams.delete(key);
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    publish();
  }
  finally { clearTimeout(startupTimer); w.ksmResolveAuthReady(); }
}
void initialize();
