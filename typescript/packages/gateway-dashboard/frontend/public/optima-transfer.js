// This page has no account state or application scripts. Only the tab
// that opened it receives the other end of the port.
if (window.opener) {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }) => {
    port1.close();
    const form = document.forms[0];
    form.addEventListener('formdata', (event) => event.formData.set('payload', data), { once: true });
    form.submit();
  };
  window.opener.postMessage('tokedex:optima-ready', window.location.origin, [port2]);
  window.opener = null;
}
