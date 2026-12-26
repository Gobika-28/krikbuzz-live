import { useCallback, useEffect, useState } from 'react';
import { useLive } from './useLive.js';

const stored = () => { try { return JSON.parse(localStorage.getItem('kb-session')); } catch { return null; } };

async function api(path, body, token) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
      body: body && JSON.stringify(body),
    });
  } catch { throw new Error('You seem to be offline'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
  return data;
}

export default function App() {
  const [session, setSession] = useState(stored);
  const [tab, setTab] = useState('Feed');
  const [chat, setChat] = useState(null);
  const onChat = useCallback((m) => setChat((l) => (l && !l.some((x) => x.id === m.id) ? [...l, m].slice(-100) : l)), []);
  const { balls, status, summary } = useLive(onChat);

  const save = (s) => {
    setSession(s);
    try { s ? localStorage.setItem('kb-session', JSON.stringify(s)) : localStorage.removeItem('kb-session'); } catch { /* ignore */ }
  };
  const call = async (path, body) => {
    try { return await api(path, body, session?.token); }
    catch (e) { if (e.status === 401) save(null); throw e; }
  };

  return (
    <div className="app">
      <header>
        <h1>Krikbuzz Live</h1>
        {session
          ? <button className="link" onClick={() => save(null)}>Log out {session.user.name}</button>
          : <button className="link" onClick={() => setTab('Predict')}>Log in</button>}
      </header>
      <Scoreboard ball={balls.at(-1)} status={status} />
      {session && <Alerts call={call} />}
      {summary && <aside className="card"><strong>Innings {summary.innings}:</strong> {summary.text}</aside>}
      <nav aria-label="Match sections">
        {['Feed', 'Predict', 'Chat', 'Ask'].map((t) => (
          <button key={t} aria-current={tab === t ? 'page' : undefined} onClick={() => setTab(t)}>{t}</button>
        ))}
      </nav>
      <main>
        {tab === 'Feed' && <Feed balls={balls} />}
        {tab === 'Predict' && (<>
          {session ? <Predict call={call} seq={balls.at(-1)?.seq} /> : <Login onDone={save} />}
          <Leaderboard seq={balls.at(-1)?.over} />
        </>)}
        {tab === 'Chat' && <Chat chat={chat} setChat={setChat} session={session} call={call} onLogin={save} />}
        {tab === 'Ask' && (session ? <Ask call={call} /> : <Login onDone={save} />)}
      </main>
    </div>
  );
}

const toBytes = (base64) =>
  Uint8Array.from(atob(base64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function Alerts({ call }) {
  const [on, setOn] = useState(false);
  const [msg, setMsg] = useState('');
  const supported = 'serviceWorker' in navigator && 'PushManager' in window;
  useEffect(() => {
    if (supported) navigator.serviceWorker.getRegistration().then(async (r) => setOn(Boolean(await r?.pushManager.getSubscription())));
  }, [supported]);
  if (!supported) return null;
  async function toggle() {
    setMsg('');
    try {
      const reg = await navigator.serviceWorker.ready;
      const current = await reg.pushManager.getSubscription();
      if (on && current) {
        await call('/push/unsubscribe', { endpoint: current.endpoint });
        await current.unsubscribe();
        return setOn(false);
      }
      if ((await Notification.requestPermission()) !== 'granted') return setMsg('Notifications are blocked in your browser');
      const { key } = await api('/push/key');
      const sub = current ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(key) }));
      await call('/push/subscribe', { subscription: sub.toJSON() });
      setOn(true);
    } catch (e) { setMsg(e.message); }
  }
  return (
    <p className="alerts">
      <button className="link" onClick={toggle} aria-pressed={on}>{on ? '🔔 Wicket alerts on' : '🔕 Get wicket alerts'}</button>
      <span role="status">{msg}</span>
    </p>
  );
}

function Scoreboard({ ball, status }) {
  if (!ball) return <section className="board">{status === 'live' ? 'Waiting for the first ball…' : 'Connecting to the match…'}</section>;
  const { score } = ball;
  return (
    <section className="board" aria-label="Scoreboard">
      <span className={`status ${status}`} role="status">{status === 'live' ? '● Live' : 'Reconnecting… showing last score'}</span>
      <div>{ball.team} · Innings {ball.innings}</div>
      <div className="score">{score.runs}/{score.wickets} <small>({score.overs} ov)</small></div>
      <div>Run rate {score.runRate}{score.target ? ` · Target ${score.target}` : ''}</div>
    </section>
  );
}

function Feed({ balls }) {
  if (!balls.length) return <p className="empty">No balls yet.</p>;
  return (
    <ol className="feed">
      {balls.slice(-60).reverse().map((b) => (
        <li key={b.seq}>
          <span className={`chip ${b.wicket ? 'out' : b.runs >= 4 ? 'four' : ''}`}>
            {b.wicket ? 'W' : b.extraType === 'wide' ? 'Wd' : b.extraType ? 'Nb' : b.runs}
          </span>
          <span><b>{b.over - 1}.{b.ball}</b> {b.commentary}{b.ai && <small className="ai">AI</small>}</span>
        </li>
      ))}
    </ol>
  );
}

function Login({ onDone }) {
  const [signup, setSignup] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try { onDone(await api(`/auth/${signup ? 'signup' : 'login'}`, Object.fromEntries(new FormData(e.target)))); }
    catch (err) { setError(err.message); }
    setBusy(false);
  }
  return (
    <form className="card" onSubmit={submit}>
      <h2>{signup ? 'Create account' : 'Log in to join'}</h2>
      {signup && <label>Name<input name="name" required maxLength={40} autoComplete="name" /></label>}
      <label>Email<input name="email" type="email" required autoComplete="email" /></label>
      <label>Password<input name="password" type="password" required minLength={6} autoComplete={signup ? 'new-password' : 'current-password'} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button disabled={busy}>{busy ? 'Please wait…' : signup ? 'Sign up' : 'Log in'}</button>
      <button type="button" className="link" onClick={() => setSignup(!signup)}>{signup ? 'I have an account' : 'New here? Sign up'}</button>
    </form>
  );
}

function Predict({ call, seq }) {
  const [open, setOpen] = useState(null);
  const [done, setDone] = useState({});
  const [msg, setMsg] = useState('');
  useEffect(() => { api('/matches').then((d) => setOpen(d.matches[0].nextOver)).catch((e) => setMsg(e.message)); }, [seq]);
  if (!open) return <p className="empty">{msg || 'Loading…'}</p>;
  const key = `${open.cycle}-${open.innings}-${open.over}`;
  async function predict(bucket) {
    try {
      await call('/matches/demo/predictions', { innings: open.innings, over: open.over, bucket });
      setDone((d) => ({ ...d, [key]: bucket })); setMsg('');
    } catch (e) { setMsg(e.message); }
  }
  return (
    <section className="card">
      <h2>Runs in over {open.over} (innings {open.innings})?</h2>
      <p>10 points for the right range, 3 for the one next to it.</p>
      <div className="row">
        {['0-5', '6-10', '11+'].map((b) => (
          <button key={b} disabled={Boolean(done[key])} aria-pressed={done[key] === b} onClick={() => predict(b)}>{b}</button>
        ))}
      </div>
      <p role="status">{done[key] ? `Locked in: ${done[key]}` : msg}</p>
    </section>
  );
}

function Leaderboard({ seq }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const t = setTimeout(() => api('/matches/demo/leaderboard').then((d) => { setRows(d.leaderboard); setError(''); }).catch((e) => setError(e.message)), 800);
    return () => clearTimeout(t);
  }, [seq]);
  return (
    <section className="card">
      <h2>Leaderboard</h2>
      {error && <p className="error">{error}</p>}
      {!rows ? <p>Loading…</p> : !rows.length ? <p>No predictions yet. Be the first.</p> : (
        <ol>{rows.map((r) => <li key={r.userId}>{r.name} <b>{r.points} pts</b></li>)}</ol>
      )}
    </section>
  );
}

function Chat({ chat, setChat, session, call, onLogin }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { api('/matches/demo/chat').then((d) => setChat(d.messages)).catch((e) => setError(e.message)); }, [setChat]);
  async function send(e) {
    e.preventDefault();
    try { await call('/matches/demo/chat', { text }); setText(''); setError(''); }
    catch (err) { setError(err.message); }
  }
  return (<>
    <section className="card">
      <h2>Fan chat</h2>
      {!chat ? <p>Loading…</p> : !chat.length ? <p>No messages yet.</p> : (
        <ul className="chat" aria-live="polite">{chat.map((m) => <li key={m.id}><b>{m.name}</b> {m.text}</li>)}</ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {session && (
        <form className="row" onSubmit={send}>
          <input aria-label="Chat message" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} required />
          <button>Send</button>
        </form>
      )}
    </section>
    {!session && <Login onDone={onLogin} />}
  </>);
}

function Ask({ call }) {
  const [question, setQuestion] = useState('');
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  async function ask(q) {
    setBusy(true); setReply('');
    try { setReply((await call('/matches/demo/ask', { question: q })).answer); }
    catch (e) { setReply(e.message); }
    setBusy(false);
  }
  function listen() {
    const rec = new Speech();
    rec.lang = 'en-IN';
    rec.onresult = (e) => { const said = e.results[0][0].transcript; setQuestion(said); ask(said); };
    rec.onerror = () => setReply('Could not hear you. Please type instead.');
    rec.start();
  }
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); ask(question); }}>
      <h2>Ask the match</h2>
      <label>Your question<input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Who is the top scorer?" maxLength={200} required /></label>
      <div className="row">
        <button disabled={busy}>{busy ? 'Checking…' : 'Ask'}</button>
        {Speech && <button type="button" onClick={listen}>🎤 Speak</button>}
      </div>
      <p role="status">{reply}</p>
    </form>
  );
}
