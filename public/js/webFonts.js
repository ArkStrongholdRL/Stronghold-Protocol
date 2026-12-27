// First paint can use the system faces. The optional web fonts start once the UI is shown.
for (const link of document.querySelectorAll('link[data-web-fonts]')) {
  const show = () => {
    if (link.sheet) link.media = 'all';
    else link.addEventListener('load', () => { link.media = 'all'; }, { once: true });
  };
  if (link.hasAttribute('href')) show(); // source pages already open before the deployment
  else window.addEventListener('sp-ui-ready', () => {
    show();
    link.href = link.dataset.webFonts;
  }, { once: true });
}
