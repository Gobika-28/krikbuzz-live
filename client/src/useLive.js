import { useEffect, useRef, useState } from 'react';

const read = () => { try { return JSON.parse(localStorage.getItem('kb-balls')) ?? []; } catch { return []; } };
const write = (b) => { try { localStorage.setItem('kb-balls', JSON.stringify(b)); } catch { /* storage blocked */ } };

// Live connection with automatic reconnect. We remember the last seq and ask for everything after it.
export function useLive(onChat) {
  const [balls, setBalls] = useState(read);
  const [status, setStatus] = useState('connecting');
  const [summary, setSummary] = useState(null);
  const lastSeq = useRef(balls.at(-1)?.seq ?? 0);
  const chatRef = useRef(onChat);
  chatRef.current = onChat;

  useEffect(() => {
    let ws, timer, watchdog, attempt = 0, closed = false;
    async function connect() {
      // If we are far behind (or the server was reset), start from the current innings instead of replaying everything.
      try {
        const data = await (await fetch(`/api/matches/demo/balls?since=${Math.max(lastSeq.current - 1, 0)}`)).json();
        const gap = data.balls.length;
        if (gap === 0 && lastSeq.current > 0) { lastSeq.current = 0; setBalls([]); }
        else if (gap > 300) { lastSeq.current = data.balls.at(-300).seq; setBalls([]); }
      } catch { /* offline: the socket retry handles it */ }
      if (closed) return;
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?matchId=demo&since=${lastSeq.current}`);
      const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ws.close(), 12000); };
      ws.onopen = () => { attempt = 0; setStatus('live'); alive(); };
      ws.onmessage = (e) => {
        alive();
        const m = JSON.parse(e.data);
        if (m.type === 'ball' && m.seq > lastSeq.current) {
          lastSeq.current = m.seq;
          setBalls((list) => { const next = [...list, m].slice(-300); write(next); return next; });
        } else if (m.type === 'commentary') {
          setBalls((list) => list.map((b) => (b.seq === m.seq ? { ...b, commentary: m.text, ai: true } : b)));
        } else if (m.type === 'chat') chatRef.current(m);
        else if (m.type === 'summary') setSummary(m);
      };
      ws.onclose = () => {
        clearTimeout(watchdog);
        if (closed) return;
        setStatus('reconnecting');
        timer = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 10000) + Math.random() * 500);
      };
    }
    connect();
    return () => { closed = true; clearTimeout(timer); clearTimeout(watchdog); ws?.close(); };
  }, []);

  return { balls, status, summary };
}
