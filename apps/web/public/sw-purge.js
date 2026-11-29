/* Unregister any existing SW and clear caches to fix stale-deploy white-screen */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(function (regs) {
    regs.forEach(function (r) { r.unregister(); });
    if (regs.length && !sessionStorage.getItem('sw_purged')) {
      sessionStorage.setItem('sw_purged', '1');
      caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
      location.reload();
    }
  });
}
