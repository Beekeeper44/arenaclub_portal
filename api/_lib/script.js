// Calls the Apps Script web app (apps-script/Code.gs) and turns its answers into JSON or a clear error.
const { err } = require('./db');

// Apps Script answers a POST with a 302 to script.googleusercontent.com; fetch that with GET to get the result.
async function callScript(target, payload) {
  if (/\/dev(\?|$)/.test(target)) throw err(500, 'SHEETS_WRITE_URL ends in /dev. Use the Web app URL that ends in /exec.');
  let r = await fetch(target, { method: payload ? 'POST' : 'GET', headers: payload ? { 'Content-Type': 'text/plain' } : {}, body: payload || undefined, redirect: 'manual' });
  for (let i = 0; i < 4 && r.status >= 300 && r.status < 400 && r.headers.get('location'); i++) r = await fetch(r.headers.get('location'), { redirect: 'manual' });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) {
    const title = ((text.match(/<title>([^<]*)<\/title>/i) || [])[1] || '').trim();
    const where = String(r.url || '');
    if (/accounts\.google\.com|ServiceLogin|Sign in/i.test(where + ' ' + title + ' ' + text.slice(0, 2000)))
      throw err(502, 'The Apps Script asks for a Google sign-in. In Apps Script: Deploy → Manage deployments → Edit → Who has access: Anyone (not "Anyone with Google account" or "Anyone within Arena Club"), then Deploy.');
    if (/Script function not found: doPost/i.test(text)) throw err(502, 'The deployed Apps Script has no doPost. Paste the latest Code.gs, then Deploy → Manage deployments → Edit → Version: New version → Deploy.');
    if (/Script function not found: doGet/i.test(text)) throw err(502, 'The deployed Apps Script is an old version. Deploy → Manage deployments → Edit → Version: New version → Deploy.');
    if (r.status === 404) throw err(502, 'SHEETS_WRITE_URL was not found (404). Copy the Web app URL again from Deploy → Manage deployments.');
    throw err(502, `Sheet writer answered with a web page, not data (HTTP ${r.status}${title ? ', “' + title.slice(0, 80) + '”' : ''}). Check the Apps Script deployment: Execute as Me, Who has access Anyone.`);
  }
}


module.exports = { callScript };
