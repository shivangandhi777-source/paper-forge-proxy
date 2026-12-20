'use strict';
/* Local dev server. The deployed form is api/*.js on Vercel; both run lib/core.js. */
const http = require('http');
const { handle } = require('./lib/core');

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  handle(req, res, (req.url || '/').split('?')[0]).catch((e) => {
    try { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: 'server error' })); } catch (e2) {}
    console.error(e);
  });
});

server.listen(PORT, () => console.log('paper-forge-proxy on ' + PORT + ', key ' + (process.env.GEMINI_API_KEY ? 'set' : 'MISSING')));
