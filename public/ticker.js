// Browsers slow down the timers of a page in the background, but not those of a worker. So this one keeps the time.
setInterval(() => postMessage(0), 3000);
