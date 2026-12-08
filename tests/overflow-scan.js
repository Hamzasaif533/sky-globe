// Finds text that spills out of its box. Load in the browser console:
//   eval(await (await fetch('/tests/overflow-scan.js')).text()); __scan('label')
window.__scan = (label) => {
  const out = [];
  const boxSel = '.tile, li, .card, .chip, button, .seg, .route, .d-alert, .em-box, .sf-link, .safety summary, .field, .opt';
  for (const el of document.querySelectorAll('#side *, #menu *, header *, #toast')) {
    if (!el.offsetParent || !el.childNodes.length) continue;
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!hasText) continue;
    const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    const box = el.parentElement && el.parentElement.closest(boxSel);
    let why = '';
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflow === 'visible' && cs.display !== 'inline') why = `scrollWidth ${el.scrollWidth}>${el.clientWidth}`;
    if (box) {
      const b = box.getBoundingClientRect();
      const d = Math.max(r.right - b.right, b.left - r.left);   // sideways only: panels scroll vertically
      if (d > 1) why += ` outside ${box.className || box.tagName} by ${Math.round(d)}px`;
    }
    if (r.right > innerWidth + 1) why += ' past screen edge';
    if (why) out.push(`${el.tagName.toLowerCase()}.${el.className || ''} "${el.textContent.trim().slice(0, 40)}" → ${why}`);
  }
  return { label, n: out.length, out: [...new Set(out)].slice(0, 25) };
};
