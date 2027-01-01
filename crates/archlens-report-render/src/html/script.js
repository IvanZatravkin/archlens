const open = id => {
  document.querySelectorAll('.pn').forEach(p => p.hidden = p.id !== 'p-' + id);
  document.querySelectorAll('[data-open]').forEach(g => g.classList.toggle('sel', g.dataset.open === id));
  document.body.classList.add('open');
};
document.addEventListener('click', ev => {
  const openLink = ev.target.closest('a[href^="#open="]');
  if (openLink) {
    ev.preventDefault();
    const id = openLink.getAttribute('href')?.slice(6);
    if (id) {
      open(id);
      if (location.hash !== '#open=' + id && history.replaceState) history.replaceState(null, '', '#open=' + id);
    }
    return;
  }
  if (ev.target.closest('a[href]')) return;
  const g = ev.target.closest('[data-open]');
  if (g) open(g.dataset.open);
  else if (ev.target.closest('.x')) document.body.classList.remove('open');
});
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') return document.body.classList.remove('open');
  if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.closest?.('a[href]')) return;
  const g = (ev.key === 'Enter' || ev.key === ' ') && ev.target.closest?.('[data-open]');
  if (g) { ev.preventDefault(); open(g.dataset.open); }
});
const syncHash = () => { const m = location.hash.match(/open=([\w-]+)/); if (m) open(m[1]); };
window.addEventListener('hashchange', syncHash);
syncHash();