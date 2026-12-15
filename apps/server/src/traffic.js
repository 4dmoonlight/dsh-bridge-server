function counters() {
  return {
    bytes_in: 0, bytes_out: 0, connections_opened: 0, upgrade_requests: 0,
    http_requests: 0, http_completed: 0, http_aborted: 0, http_4xx: 0, http_5xx: 0,
  };
}

// Share one window across the Hub and the optional portal TLS listener.
// Socket deltas cover keep-alive, streams and upgrades without reading bodies.
export function createTrafficLog(logger) {
  const samples = new Set();
  let totals = counters();
  let responseMs = 0;
  let started = performance.now();

  function connection(socket) {
    totals.connections_opened++;
    let read = 0;
    let written = 0;
    function sample() {
      const { bytesRead, bytesWritten } = socket;
      totals.bytes_in += Math.max(0, bytesRead - read);
      totals.bytes_out += Math.max(0, bytesWritten - written);
      read = bytesRead;
      written = bytesWritten;
      if (socket.destroyed) samples.delete(sample);
    }
    samples.add(sample);
    socket.once('close', sample);
  }

  function request(_req, res) {
    const start = performance.now();
    totals.http_requests++;
    res.once('close', () => {
      if (!res.writableFinished) {
        totals.http_aborted++;
        return;
      }
      totals.http_completed++;
      responseMs += performance.now() - start;
      if (res.statusCode >= 500) totals.http_5xx++;
      else if (res.statusCode >= 400) totals.http_4xx++;
    });
  }

  function flush() {
    for (const sample of samples) sample();
    const now = performance.now();
    const window_ms = Math.round(now - started);
    started = now;
    if (!Object.values(totals).some(Boolean)) return;
    const stats = totals;
    const http_avg_ms = stats.http_completed ? Math.round(responseMs / stats.http_completed) : null;
    totals = counters();
    responseMs = 0;
    try {
      logger.info?.(JSON.stringify({
        ts: new Date().toISOString(), component: 'hub', level: 'info', event: 'traffic.summary',
        window_ms, ...stats, active_connections: samples.size, http_avg_ms,
      }));
    } catch { /* Logging is best effort. */ }
  }

  const timer = setInterval(flush, 60_000);
  timer.unref();
  return {
    observe(server) {
      server.on('connection', connection);
      server.prependListener('request', request);
      server.on('upgrade', () => { totals.upgrade_requests++; });
    },
    close() {
      clearInterval(timer);
      flush();
    },
  };
}
