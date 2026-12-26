import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './style.css';

createRoot(document.getElementById('root')).render(<App />);
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('/sw.js').then(async () => {
    // cache the built assets too, so the first visit already works offline
    await navigator.serviceWorker.ready;
    const assets = [...document.querySelectorAll('script[src], link[rel=stylesheet]')].map((e) => e.src || e.href);
    (await caches.open('krikbuzz-v1')).addAll(assets);
  });
}
