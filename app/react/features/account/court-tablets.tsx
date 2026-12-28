// Court tablets (#68). The director's panel in Setup shows a code for one court (6 numbers and a QR code) and lists
// the paired tablets with Remove. The tablet's dialog turns the code into its own key; it needs no account.
import { useEffect, useRef, useState } from 'react';
import { encode } from 'uqr';
import { accessRequest } from './access-ui.tsx';

export type TabletCourt = { id: string; name: string };
export type TabletView = { court: string; name: string; expiresAt: string };
export type PairedDevice = { key: string; id: string; tournamentId: string; court: 'A' | 'B' | 'C'; name: string; expiresAt: string };
type Tablet = { id: string; court: string; name: string; connected: boolean; expiresAt: string };
type Code = { court: string; code: string; secret: string; expiresAt: string; known: string[] };
const PAIR_HASH = '#pair=';
const until = (iso: string) => new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 2 });
  const path = data.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : '')).join('');
  return <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code for the tablet" shapeRendering="crispEdges"><path d={path} fill="currentColor" /></svg>;
}

export function CourtTablets({ id, token, courts }: { id: string; token: string; courts: () => TabletCourt[] }) {
  const [tablets, setTablets] = useState<Tablet[]>([]), [code, setCode] = useState<Code | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [loadError, setLoadError] = useState(''), [notice, setNotice] = useState('');
  const url = `/api/tournaments/${encodeURIComponent(id)}/court-devices`;
  const list = courts(), nameOf = (court: string) => list.find(c => c.id === court)?.name || `Court ${court}`;
  // The sign-in token changes every so often; the panel and a shown code stay.
  const auth = useRef(token); auth.current = token;
  useEffect(() => {
    let active = true;
    const load = () => accessRequest<{ devices: Tablet[] }>(url, auth.current).then(result => {
      if (!active) return;
      setTablets(result.devices); setLoadError('');
      if (!code) return;
      const joined = result.devices.find(t => t.court === code.court && !code.known.includes(t.id));
      if (joined) { setCode(null); setNotice(`${joined.name} is connected to ${nameOf(joined.court)}.`); }
      else if (Date.parse(code.expiresAt) <= Date.now()) { setCode(null); setNotice('The code is too old. Show a new one.'); }
    }).catch(e => { if (active && !code) setLoadError((e as Error).message); });
    void load();
    // Often while a code waits for its tablet, else only to keep "connected" current.
    const timer = setInterval(() => { if (!document.hidden && document.querySelector('[data-testid="court-tablets"]')?.getClientRects().length) void load(); }, code ? 3000 : 20000);
    return () => { active = false; clearInterval(timer); };
  }, [url, code]);
  async function run(work: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await work(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const show = (court: string) => run(async () => {
    const { devices } = await accessRequest<{ devices: Tablet[] }>(url, token);
    const next = await accessRequest<Omit<Code, 'known'>>(url, token, 'POST', { court });
    setTablets(devices); setCode({ ...next, known: devices.map(t => t.id) });
  });
  const remove = (tablet: Tablet) => {
    if (!window.confirm(`Remove ${tablet.name} from ${nameOf(tablet.court)}? It stops scoring right away. Scores it has not sent yet stay on the tablet.`)) return;
    void run(async () => { setTablets((await accessRequest<{ devices: Tablet[] }>(url, token, 'DELETE', { id: tablet.id })).devices); setNotice(`${tablet.name} was removed.`); });
  };
  return <section className="ksm-access-section" data-testid="court-tablets"><h4>Court tablets</h4>
    <p>A court tablet needs no account. It opens on one court's scoring screen and stops working after the event.</p>
    <div className="ksm-tablet-courts">{list.map(court => <button key={court.id} type="button" disabled={busy} data-testid={`tablet-code-${court.id.toLowerCase()}`} onClick={() => { void show(court.id); }}>Add a tablet for {court.name}</button>)}</div>
    {code && <div className="ksm-tablet-code" data-testid="tablet-code">
      <QrCode text={`${location.origin}/${PAIR_HASH}${code.secret}`} />
      <div><strong>{nameOf(code.court)}</strong>
        <output data-testid="tablet-code-numbers">{code.code.slice(0, 3)} {code.code.slice(3)}</output>
        <p>Scan this with the tablet's camera, or choose “Set up a court tablet” in the Tournament Library on the tablet and type the numbers. It works once, for 5 minutes.</p>
        <button type="button" className="secondary" onClick={() => setCode(null)}>Hide</button></div>
    </div>}
    <ul className="ksm-access-list">{tablets.map(tablet => <li key={tablet.id} data-testid="court-tablet">
      <div><strong>{nameOf(tablet.court)} · {tablet.name}</strong><span>{tablet.connected ? 'Connected' : 'Not connected now'} · works until {until(tablet.expiresAt)}</span></div>
      <button type="button" className="secondary" disabled={busy} aria-label={`Remove ${tablet.name} from ${nameOf(tablet.court)}`} onClick={() => remove(tablet)}>Remove</button>
    </li>)}</ul>
    {(error || loadError) && <p role="alert">{error || loadError}</p>}{notice && <p role="status">{notice}</p>}
  </section>;
}

/** Takes the QR code's secret out of the address, so it is not kept in the history or shared by accident. */
function takeSecret(): string {
  if (!location.hash.startsWith(PAIR_HASH)) return '';
  const secret = location.hash.slice(PAIR_HASH.length);
  history.replaceState(history.state, '', location.pathname + location.search);
  return secret;
}
export function PairTablet({ pair, refusal }: { pair: (device: PairedDevice) => void; refusal: () => string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false), [secret, setSecret] = useState(''), [code, setCode] = useState(''), [name, setName] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    const show = () => { setSecret(''); setCode(''); setError(''); setOpen(true); };
    const scanned = () => { const found = takeSecret(); if (found) { setError(''); setSecret(found); setOpen(true); } };
    scanned();
    window.addEventListener('ksm:pair-tablet', show); window.addEventListener('hashchange', scanned);
    return () => { window.removeEventListener('ksm:pair-tablet', show); window.removeEventListener('hashchange', scanned); };
  }, []);
  useEffect(() => { if (open) dialog.current?.showModal(); }, [open]);
  if (!open) return null;
  async function connect() {
    const refused = refusal();
    if (refused) { setError(refused); return; }
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/court-devices/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...(secret ? { secret } : { code }), name }) });
      const result = await response.json();
      if (!response.ok) { setSecret(''); throw new Error(result.error || 'The tablet could not be connected.'); }
      pair(result as PairedDevice);
    } catch (e) { setError(e instanceof TypeError ? 'Connect to the internet, then try again.' : (e as Error).message); setBusy(false); }
  }
  return <dialog ref={dialog} className="ksm-people-dialog" onCancel={() => setOpen(false)} aria-labelledby="pair-title" data-testid="pair-tablet">
    <div className="ksm-people-heading"><h2 id="pair-title">Set up a court tablet</h2><button type="button" onClick={() => setOpen(false)}>Close</button></div>
    <p>{secret ? 'This device will score one court. No account is needed.' : 'Type the 6 numbers the director shows. No account is needed.'}</p>
    <form className="ksm-access-form" onSubmit={event => { event.preventDefault(); void connect(); }}>
      {!secret && <label>Code <input className="ksm-pair-code" inputMode="numeric" autoComplete="one-time-code" required autoFocus maxLength={7} pattern="[0-9]{3} ?[0-9]{3}" title="6 numbers" value={code} onChange={event => setCode(event.target.value)} data-testid="pair-code" /></label>}
      <label>Tablet name (optional) <input maxLength={40} placeholder="Tablet" value={name} onChange={event => setName(event.target.value)} data-testid="pair-name" /></label>
      <button type="submit" disabled={busy} data-testid="pair-connect">Connect this tablet</button>
    </form>
    {error && <p role="alert">{error}</p>}
  </dialog>;
}

export function CourtTabletMenu({ device, tournament, leave }: { device: TabletView; tournament: string; leave: () => Promise<string> }) {
  const [error, setError] = useState('');
  async function stop() {
    if (window.confirm(`Stop using this tablet for ${device.name}? You need a new code from the director to use it again.`)) setError(await leave());
  }
  return <details className="ksm-account-menu"><summary data-testid="court-device-menu">Court tablet</summary><div className="ksm-account-panel">
    <strong>{device.name}</strong><span>{tournament}</span><span>Works until {until(device.expiresAt)}</span>
    <button type="button" onClick={() => { void stop(); }} data-testid="court-device-leave">Stop using this tablet</button>
    {error && <span role="alert">{error}</span>}
  </div></details>;
}
