/*
 * The viva route, without a key and without the network.
 *
 *   node tests/viva.test.js
 *
 * Gemini is replaced with a stand-in that records the request it was given and
 * answers the way the real one does. Everything else is the real function:
 * the prompt it builds, the caps, the retry, the CORS headers and the error
 * words a student ends up reading.
 */
'use strict';

process.env.GEMINI_API_KEY = 'test-key';

const calls = [];
let reply = null;      // what the stand-in answers, per call
let replyIndex = 0;

global.fetch = async function (url, init) {
  const body = JSON.parse(init.body);
  calls.push({
    url: url,
    model: decodeURIComponent(String(url).split('/models/')[1].split(':')[0]),
    prompt: body.contents[0].parts[0].text,
    config: body.generationConfig
  });
  const next = typeof reply === 'function' ? reply(replyIndex, calls.length) : reply;
  replyIndex += 1;
  if (next && next.networkError) throw new Error('network down');
  const status = (next && next.status) || 200;
  const payload = next && Object.prototype.hasOwnProperty.call(next, 'json') ? next.json : next;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status: status,
    text: async () => text
  };
};

const { handle } = require('../lib/core');

let passed = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) { passed += 1; return; }
  failures.push(name + (detail ? ' :: ' + detail : ''));
}

function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
    'got ' + JSON.stringify(actual) + ', wanted ' + JSON.stringify(expected));
}

/* A Gemini-shaped reply carrying the JSON the examiner is asked for. */
function gemini(text) {
  return { candidates: [{ content: { parts: [{ text: text }] } }] };
}

function makeReq(payload, opts) {
  const o = opts || {};
  return {
    method: o.method || 'POST',
    headers: Object.assign({ origin: o.origin === undefined ? 'https://shivangandhi777-source.github.io' : o.origin }, o.headers || {}),
    socket: { remoteAddress: o.ip || '10.0.0.1' },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload)
  };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(b) { this.body = b || ''; }
  };
}

async function call(route, payload, opts) {
  const req = makeReq(payload, opts);
  const res = makeRes();
  await handle(req, res, route || '/api/viva');
  let json = null;
  try { json = JSON.parse(res.body); } catch (e) { json = null; }
  return { status: res.statusCode, headers: res.headers, json: json, raw: res.body };
}

const TURN = JSON.stringify({ question: 'Why does oxygen have to get in through the stomata?', kind: 'question', concept: 'Gas exchange in a leaf' });

const CHAPTER = {
  chapter: 'Life Processes (Class 10 Science)',
  concepts: ['Nutrition in Amoeba', 'Gas exchange in a leaf', 'Digestion of starch'],
  transcript: [
    { question: 'How does an Amoeba take in food?', answer: 'With pseudopodia, into a food vacuole.' }
  ]
};

(async function run() {
  /* ---------- the happy path ---------- */

  calls.length = 0; replyIndex = 0; reply = gemini(TURN);
  let r = await call('/api/viva', CHAPTER);
  eq('a good turn answers 200', r.status, 200);
  eq('the app gets a question back', r.json.data.question, 'Why does oxygen have to get in through the stomata?');
  eq('the kind comes through', r.json.data.kind, 'question');
  eq('the concept comes through', r.json.data.concept, 'Gas exchange in a leaf');
  eq('one upstream call', calls.length, 1);
  eq('the default model is the fast one', calls[0].model, 'gemini-flash-lite-latest');
  eq('the reply is asked for as JSON', calls[0].config.responseMimeType, 'application/json');
  check('the prompt names the chapter', calls[0].prompt.indexOf('Life Processes (Class 10 Science)') !== -1);
  check('the prompt lists the topics', calls[0].prompt.indexOf('Nutrition in Amoeba; Gas exchange in a leaf; Digestion of starch') !== -1);
  check('the prompt carries the conversation', calls[0].prompt.indexOf('A1: With pseudopodia, into a food vacuole.') !== -1);
  check('the prompt asks for the next question', calls[0].prompt.indexOf('Ask the next question now') !== -1);
  check('the app never sends the prompt itself', calls[0].prompt.indexOf('systemInstruction') === -1);

  /* ---------- the first question, and the model choice ---------- */

  calls.length = 0; replyIndex = 0; reply = gemini(TURN);
  r = await call('/api/viva', { chapter: 'Life Processes', concepts: [] });
  eq('a session with no history still starts', r.status, 200);
  check('an empty session says so', calls[0].prompt.indexOf('This is the start of the session') !== -1);

  calls.length = 0; replyIndex = 0; reply = gemini(TURN);
  r = await call('/api/viva', Object.assign({ model: 'gemini-flash-latest' }, CHAPTER));
  eq('the careful model is honoured', calls[0].model, 'gemini-flash-latest');
  eq('and it is still one call', calls.length, 1);

  calls.length = 0; replyIndex = 0; reply = gemini(TURN);
  r = await call('/api/viva', Object.assign({ model: 'gemini-pro-ultra' }, CHAPTER));
  eq('an unknown model falls back to the default', calls[0].model, 'gemini-flash-lite-latest');
  eq('and the client cannot choose one', calls.length, 1);

  /* ---------- the topic comes from the chapter's list ---------- */

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ question: 'Why does the leaf need to let gas in at all?', kind: 'pushback', concept: 'gas exchange in leaves' }));
  r = await call('/api/viva', CHAPTER);
  eq('a reworded topic is snapped to the chapter wording', r.json.data.concept, 'Gas exchange in a leaf');

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ question: 'What happens inside the food vacuole?', kind: 'question', concept: 'digestion of starch' }));
  r = await call('/api/viva', CHAPTER);
  eq('a topic named in lower case still lands exactly', r.json.data.concept, 'Digestion of starch');

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ question: 'How does the leaf take in carbon dioxide through the stomata?', kind: 'question', concept: 'something else entirely' }));
  r = await call('/api/viva', CHAPTER);
  eq('a label that matches nothing falls back to the topic the question is about', r.json.data.concept, 'Gas exchange in a leaf');

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ question: 'How does the leaf take in carbon dioxide?', kind: 'question' }));
  r = await call('/api/viva', CHAPTER);
  eq('a missing topic is filled from the question', r.json.data.concept, 'Gas exchange in a leaf');

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ question: 'What is 2 plus 2?', kind: 'question', concept: 'arithmetic' }));
  r = await call('/api/viva', CHAPTER);
  eq('with nothing to go on the label is left alone rather than guessed', r.json.data.concept, 'arithmetic');
  check('the prompt tells the model to copy the topic exactly', calls[0].prompt.indexOf('copy one line from rule 7 exactly') !== -1);

  /* ---------- marking an answer, with the quote guard ---------- */

  const IDEAS = ['pseudopodia', 'engulf', 'food vacuole', 'intracellular digestion'];
  const ANSWER = 'It pushes out pseudopodia to engulf the food, and the food sits in a food vacuole where enzymes digest it inside the cell.';
  const markBody = { chapter: 'Life Processes', concept: 'Nutrition in Amoeba', ideas: IDEAS, answer: ANSWER };

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ credited: [
    { idea: 1, quote: 'pushes out pseudopodia' },
    { idea: 2, quote: 'engulf the food' },
    { idea: 3, quote: 'food vacuole' }
  ] }));
  r = await call('/api/viva-mark', markBody);
  eq('a marked answer answers 200', r.status, 200);
  eq('the quoted ideas are credited', r.json.data.credited.map((c) => c.idea), ['pseudopodia', 'engulf', 'food vacuole']);
  eq('each credit carries the words the student used', r.json.data.credited[0].quote, 'pushes out pseudopodia');
  eq('nothing is thrown away when the quotes are real', r.json.data.rejected, 0);
  check('the marking prompt carries the ideas', calls[0].prompt.indexOf('3. food vacuole') !== -1);
  check('the marking prompt carries the answer', calls[0].prompt.indexOf('pushes out pseudopodia') !== -1);

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ credited: [
    { idea: 1, quote: 'pushes out pseudopodia' },
    { idea: 4, quote: 'it digests the food inside the cell' }
  ] }));
  r = await call('/api/viva-mark', markBody);
  eq('a quote the student never said is thrown away', r.json.data.credited.map((c) => c.idea), ['pseudopodia']);
  eq('and it is counted as rejected', r.json.data.rejected, 1);

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ credited: [{ idea: 2, quote: '' }] }));
  r = await call('/api/viva-mark', markBody);
  eq('a credit with no quote is thrown away', r.json.data.credited.length, 0);
  eq('and counted', r.json.data.rejected, 1);

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ credited: [{ idea: 9, quote: 'food vacuole' }] }));
  r = await call('/api/viva-mark', markBody);
  eq('an idea that is not in the list is thrown away', r.json.data.credited.length, 0);

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ credited: [{ idea: 1, quote: 'PSEUDOPODIA' }] }));
  r = await call('/api/viva-mark', markBody);
  eq('case and punctuation do not break a real quote', r.json.data.credited.map((c) => c.idea), ['pseudopodia']);

  calls.length = 0; replyIndex = 0;
  reply = gemini('not json');
  r = await call('/api/viva-mark', markBody);
  eq('a reply that is not JSON is a 502, so the app keeps its own score', r.status, 502);

  r = await call('/api/viva-mark', { ideas: [], answer: 'x' });
  eq('nothing to mark is a 400', r.status, 400);

  /* ---------- the caps ---------- */

  calls.length = 0; replyIndex = 0; reply = gemini(TURN);
  const long = {
    chapter: 'x'.repeat(400),
    concepts: new Array(30).fill('y'.repeat(200)),
    transcript: new Array(80).fill({ question: 'q'.repeat(200), answer: 'a'.repeat(200) })
  };
  r = await call('/api/viva', long);
  eq('a huge session still answers', r.status, 200);
  check('the chapter is cut to its cap', calls[0].prompt.indexOf('x'.repeat(141)) === -1);
  check('only forty turns are kept', (calls[0].prompt.match(/^Q\d+:/gm) || []).length === 40, String((calls[0].prompt.match(/^Q\d+:/gm) || []).length));
  check('only twenty topics are kept', (calls[0].prompt.match(/; /g) || []).length <= 19, String((calls[0].prompt.match(/; /g) || []).length));
  check('the prompt stays a sane size', calls[0].prompt.length < 60000, String(calls[0].prompt.length));

  r = await call('/api/viva', { chapter: 'Life', blob: 'z'.repeat(200 * 1024) });
  eq('an oversized body is refused', r.status, 413);
  eq('in plain words', r.json.error, 'That conversation is too long for the free service.');

  /* ---------- a reply the app cannot use ---------- */

  calls.length = 0; replyIndex = 0;
  reply = function (n) { return gemini(n === 0 ? 'not json at all' : TURN); };
  r = await call('/api/viva', CHAPTER);
  eq('a broken reply is retried', calls.length, 2);
  eq('the retry is on the other model', calls[1].model, 'gemini-flash-latest');
  eq('and the student still gets a question', r.status, 200);

  calls.length = 0; replyIndex = 0;
  reply = function (n) { return gemini(n === 0 ? JSON.stringify({ kind: 'question' }) : TURN); };
  r = await call('/api/viva', CHAPTER);
  eq('a reply with no question in it is retried too', calls.length, 2);
  eq('and then works', r.status, 200);

  calls.length = 0; replyIndex = 0;
  reply = gemini(JSON.stringify({ kind: 'question', concept: 'nothing' }));
  r = await call('/api/viva', CHAPTER);
  eq('a reply with no question twice is a 502', r.status, 502);
  eq('with words a student can read', r.json.error, 'The free service could not answer.');
  eq('it did try both models', calls.length, 2);

  /* ---------- the service is busy ---------- */

  calls.length = 0; replyIndex = 0;
  reply = { status: 429, json: { error: 'quota' } };
  r = await call('/api/viva', CHAPTER);
  eq('a busy model answers 429', r.status, 429);
  eq('and says so plainly', r.json.error, 'The free service is busy right now.');
  eq('both models were tried', calls.length, 2);

  calls.length = 0; replyIndex = 0;
  reply = { networkError: true };
  r = await call('/api/viva', CHAPTER);
  eq('a dropped connection is a 502', r.status, 502);

  /* ---------- what a browser is allowed to read ---------- */

  calls.length = 0; replyIndex = 0; reply = gemini(TURN);
  r = await call('/api/viva', CHAPTER, { origin: 'https://shivangandhi777-source.github.io' });
  eq('the app origin is allowed', r.headers['access-control-allow-origin'], 'https://shivangandhi777-source.github.io');
  eq('and the reply varies by origin', r.headers.vary, 'Origin');

  r = await call('/api/viva', CHAPTER, { origin: 'https://somewhere-else.example' });
  eq('another origin is not allowed', r.headers['access-control-allow-origin'], undefined);

  r = await call('/api/viva', CHAPTER, { origin: 'http://localhost:8099' });
  eq('a local server is allowed, for testing', r.headers['access-control-allow-origin'], 'http://localhost:8099');

  /* ---------- routes and methods ---------- */

  r = await call('/api/viva', CHAPTER, { method: 'GET' });
  eq('GET is not a turn', r.status, 404);

  r = await call('/api/viva', 'not json at all');
  eq('a body that is not JSON is a 400', r.status, 400);

  r = await call('/health', null, { method: 'GET' });
  eq('health still answers', r.status, 200);
  eq('health lists the viva caps', r.json.limits.vivaPerIpPerHour, 60);
  /* The careful model took 13.4s on 28 Dec 2026. A budget under that would swap it for
     the fast one on every single turn, silently. */
  check('the chosen model gets longer than it takes', r.json.limits.vivaFirstTimeoutMs >= 15000, String(r.json.limits.vivaFirstTimeoutMs));

  /* ---------- the per-IP bucket ---------- */

  calls.length = 0; replyIndex = 0; reply = gemini(TURN);
  const ip = '10.9.9.9';
  for (let i = 0; i < 60; i += 1) await call('/api/viva', CHAPTER, { ip: ip });
  r = await call('/api/viva', CHAPTER, { ip: ip });
  eq('the sixty-first turn in an hour is refused', r.status, 429);
  check('and it is not the page-marking bucket that filled', (await call('/api/mark', { image: 'data:image/jpeg;base64,AAAA', questions: [{ number: 'Q1', text: 'x', marks: 2 }] }, { ip: ip })).status !== 429);

  if (failures.length) {
    console.error('FAIL ' + failures.length + ' of ' + (passed + failures.length));
    failures.forEach(function (f) { console.error('  - ' + f); });
    process.exit(1);
  }
  console.log('ok ' + passed + ' viva checks');
})().catch(function (e) {
  console.error('crashed', e);
  process.exit(1);
});
