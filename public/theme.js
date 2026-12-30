// Runs before the page is drawn, so that a saved choice of dark or light colours does not flash.
try { const t = JSON.parse(localStorage.getItem('claude-watch') || '{}').theme; if (t === 'dark') document.documentElement.dataset.theme = t; } catch { /* no saved choice */ }
