/* Paper Forge proxy core.
 *
 * Holds one Gemini key so a student never sees one. Two fixed operations, no
 * arbitrary model, no arbitrary URL, no pass-through of a caller's prompt.
 *
 * POST /api/mark    { image, questions[], subject, chapter, fixNote? }
 * POST /api/scheme  { image }
 * POST /api/review  { image, subject?, chapter?, pageNote?, fixNote? }
 * POST /api/practice { topic, marks?, subject?, chapter?, avoid? }
 * POST /api/viva    { chapter, concepts[], transcript[], model? }
 * GET  /health
 *
 * The prompt templates below are the same ones in the app's assets/extract.js.
 * If you change one, change both.
 */
'use strict';

const KEY = process.env.GEMINI_API_KEY || '';
const MODEL = 'gemini-flash-lite-latest';
/* A second model on the same free project, used only when the first is out of capacity.
   The client cannot choose either of them: the choice stays here. */
const FALLBACK_MODEL = 'gemini-flash-latest';
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/';

/* Hard caps. These are the release gates, not tuning knobs. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;      // whole request (host body limit is 4.5 MB)
const MAX_IMAGE_CHARS = 3000000;             // base64 image, about 2.2 MB of pixels
const MAX_QUESTIONS = 30;
const MAX_QUESTION_CHARS = 900;
const MAX_SCHEME_CHARS = 1600;
const MAX_FIX_NOTE = 500;
const PER_IP_PER_HOUR = 30;    // a person poking at it for ten minutes never reaches this; it stops a loop
const PER_IP_PER_DAY = 100;
const GLOBAL_PER_DAY = 600;    // five days of remote judging across many judges

/* RankPulse's viva is one call per answer, not one per page: a fifteen-question session is
   fifteen calls from the same person. So it counts in its own bucket, with room for a whole
   session plus a second try, and it never eats the page-marking allowance. The daily ceiling
   for everyone is shared, because both apps spend the same free key. */
const MAX_VIVA_BYTES = 96 * 1024;
const MAX_TURNS = 40;                  // the conversation kept, not the session length
const MAX_VIVA_QUESTION_CHARS = 500;
const MAX_ANSWER_CHARS = 1500;
const MAX_CONCEPTS = 20;
const MAX_CONCEPT_CHARS = 90;
const MAX_CHAPTER_CHARS = 140;
const VIVA_PER_IP_PER_HOUR = 60;
const VIVA_PER_IP_PER_DAY = 200;
/* The careful model thinks before it answers and takes about thirteen seconds, which is
   longer than the page routes will wait. Measured on 28 Dec 2026: flash-lite 0.6 to 0.9s,
   flash 13.4s. A student who chose it waits for it rather than being quietly swapped for
   the fast one. */
const VIVA_FIRST_TIMEOUT_MS = 20000;
/* Marking one answer: the ideas come from the chapter's own question bank, so
   there are never many, and the answer is one spoken paragraph. */
const MAX_MARK_IDEAS = 20;
const MAX_IDEA_CHARS = 160;
/* The two aliases RankPulse's start screen offers. A client names one of these or gets the
   default: it never names a model of its own. */
const VIVA_MODELS = [MODEL, FALLBACK_MODEL];
/* The host kills a function at 60s, so three attempts must fit inside that:
   12s + 0.4 + 20s + 1.1 + 20s is about 54s worst case, and a slow first attempt now
   fails over to the second model after 12s instead of 16s. A normal page takes 2 to 10s. */
const UPSTREAM_TIMEOUT_MS = 12000;
const FALLBACK_TIMEOUT_MS = 20000;
/* The host kills the function at 60s, and a killed function answers with its own error
   page, which the app cannot explain to a student. So the work carries a deadline and
   gives up with a JSON answer before the host can pull the plug. */
const TOTAL_BUDGET_MS = 46000;
/* Which code is answering, so "is this the main branch" is answerable from /api/health. */
const BUILD = process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || 'local';
const MIN_ATTEMPT_MS = 2500;

const ORIGINS = [
  'https://shivangandhi777-source.github.io',
  'http://localhost:8080',
  'http://localhost:8099'
];

const hits = new Map();        // ip -> [timestamps], the page-marking routes
const vivaHits = new Map();    // ip -> [timestamps], the viva route
let dayKey = '';
let dayCount = 0;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function cors(res, origin) {
  if (origin && ORIGINS.indexOf(origin) >= 0) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function ipOf(req) {
  const fwd = req.headers['x-forwarded-for'] || req.headers['x-real-ip'];
  return (fwd ? String(fwd).split(',')[0] : (req.socket && req.socket.remoteAddress) || 'unknown').trim();
}

function rateOk(ip, store, perHour, perDay) {
  const now = Date.now();
  const hourAgo = now - 3600000;
  const bucket = store || hits;
  const capHour = perHour || PER_IP_PER_HOUR;
  const capDay = perDay || PER_IP_PER_DAY;
  const list = (bucket.get(ip) || []).filter(t => t > now - 86400000);
  const lastHour = list.filter(t => t > hourAgo).length;
  if (lastHour >= capHour) return { ok: false, why: 'hour', limit: capHour };
  if (list.length >= capDay) return { ok: false, why: 'day', limit: capDay };
  list.push(now);
  bucket.set(ip, list);
  if (bucket.size > 5000) bucket.clear();
  return { ok: true };
}

function globalOk() {
  const t = today();
  if (t !== dayKey) { dayKey = t; dayCount = 0; }
  if (dayCount >= GLOBAL_PER_DAY) return false;
  dayCount += 1;
  return true;
}

/* ---------- prompts, kept in step with assets/extract.js ---------- */

function schemeText(q) {
  const lines = [];
  lines.push('Question ' + q.number + ' (' + q.marks + ' marks): ' + q.text);
  if (q.scheme && String(q.scheme).trim()) {
    lines.push('Marking scheme, as the teacher splits it:');
    lines.push(String(q.scheme).trim());
  } else {
    lines.push('No scheme given. Split the marks the way a CBSE examiner would: each distinct step, formula or result worth its own marks.');
  }
  return lines.join('\n');
}

function markPrompt(body) {
  const head = [
    'You are an experienced CBSE examiner marking a student\'s handwritten answer sheet.',
    'Mark strictly against the scheme given. Award step marks, method marks and the final-answer mark the way a CBSE examiner would, including marks for a correct method that ends in an arithmetic slip.',
    body.subject ? 'Subject: ' + body.subject + '.' : '',
    body.chapter ? 'Chapter: ' + body.chapter + '.' : '',
    body.pageNote ? String(body.pageNote).slice(0, 300) : '',
    'The paper:',
    body.questions.map(schemeText).join('\n\n'),
    'Return JSON only, in exactly this shape:',
    '{"questions":[{"number":"Q1","text":"the question, short","box":{"x":0.08,"y":0.22,"w":0.84,"h":0.12},',
    '"steps":[{"label":"Step 1","text":"what the student actually wrote for this step, briefly","verdict":"correct|partial|wrong|missing",',
    '"marksAwarded":1,"marksTotal":1,"concept":"the sub-topic this step tests","kind":"slip|gap","note":"one short sentence on why the mark was kept or lost"}]}],"notes":"one line on the paper overall"}',
    'Rules:',
    '- Read the handwriting. If a word is genuinely illegible, say so in that step\'s note rather than guessing a different number.',
    '- Mark only what is visible in this image. If a question\'s answer is not in this image at all, leave that question out of your reply entirely: do not guess a box for it and do not score it. If part of an answer is visible but cut off, mark what is there and say so in the note.',
    '- Never invent steps that are not in the scheme. Every step you return must be one of the scheme\'s steps.',
    '- Judge only what the scheme asks for. If a step asks for a statement or a definition, a correct statement earns the mark; do not withhold it because the student also left out a further idea the scheme did not ask for.',
    '- A step earns its marks only when the answer visibly contains what the scheme requires: the same result, the same statement, the same rule. A crossed-out answer is not an answer. If the writing is unclear, award only what is visibly there and say what was unclear in the note. Never award a mark on a guess: giving the student the benefit of the doubt is exactly how a wrong answer ends up scoring full marks.',
    '- "kind" separates two different failures, and the student is told which one it is. "slip" is a habit: a sign dropped, a unit missing, a number misread or miscopied, an arithmetic slip with the right method. "gap" is knowledge: the wrong formula, a missing theorem or definition, a proof that cannot be completed, a method that does not apply to this question. If the step was correct, use the kind it would have been had it gone wrong.',
    '- Judge the physics, not the phrasing. A correct idea written in other words earns its marks, a valid alternative method earns full marks even when it is not the one in the scheme, and an equation that states the relation the scheme asks for satisfies a statement mark. Never withhold a mark because the student wrote it differently, more briefly, or in a different order.',
    '- When a scheme asks for a statement and the student writes the equation that states it together with its condition, that is the statement: award the statement mark. Do not ask for the same idea twice in words and in symbols.',
    '- 0 <= marksAwarded <= marksTotal for every step.',
    '- "concept" is the idea the step tests, in at most 4 words, lowercase: "stretching a wire", "parallel combination", "sign convention". Reuse the exact same label for every step that tests the same idea, and never name a step instead of an idea: no "substitution factor", "final answer", "equivalent resistance" or "formula". A whole question should usually produce one concept, two at most.',
    '- The box is the answer and nothing else. Start it below the question line and end it before the next question begins: never let a box cover the question text or another answer. If the student crossed out working, leave the crossed-out part outside the box unless the answer they kept runs through it.',
    '- "box" is the rectangle around the student\'s whole answer to that question in the image, in fractions of the image width and height (0 to 1, x and y from the top-left). Be as tight as you can; it is used to draw on the photo.',
    '- "text" on each step is the student\'s own working, not your explanation.'
  ].filter(Boolean);
  let prompt = head.join('\n');
  if (body.fixNote) prompt += '\n\nYour previous reply had these problems: ' + String(body.fixNote).slice(0, MAX_FIX_NOTE) + '. Correct them and return the whole JSON again.';
  return prompt;
}

/* The second way in: a page the teacher has already marked. There is no scheme to type,
   because the teacher's marks are the scheme. The model reads those marks and explains the
   deductions; it must not mark the page again or add a fault the teacher did not mark. */
function reviewPrompt(body) {
  const head = [
    'You are an experienced CBSE examiner looking at one page of a student\'s answer sheet that their teacher has already marked by hand.',
    'The pen marks on the page are the teacher\'s: ticks, crosses, minus marks such as -1 or -1/2, totals such as 5/10 in the margin, and short remarks. Read those marks.',
    'Your job is not to mark the paper. Your job is to explain the marks the teacher has already taken off.',
    body.subject ? 'Subject: ' + String(body.subject).slice(0, 60) + '.' : '',
    body.chapter ? 'Chapter: ' + String(body.chapter).slice(0, 80) + '.' : '',
    body.pageNote ? String(body.pageNote).slice(0, 300) : '',
    'Return JSON only, in exactly this shape:',
    '{"questions":[{"number":"Q1","text":"the question this answer belongs to, short","marksAwarded":3,"marksTotal":5,"box":{"x":0.08,"y":0.22,"w":0.84,"h":0.12},"steps":[{"label":"Step 1","text":"the student\'s own line that the teacher marked wrong","verdict":"wrong|partial","marksAwarded":0,"marksTotal":1,"concept":"the sub-topic this step tests","kind":"slip|gap","note":"why it is wrong, one or two sentences","fix":"how to do it correctly, one or two sentences"}]}],"notes":"one line on this page overall"}',
    'Rules:',
    '- Return every question on the page, including the ones the teacher gave full marks: those carry their marks and an empty steps list, so the score adds up to the whole page. Explain only the marks the teacher took off; never add a fault the teacher did not mark, and never re-mark the page.',
    '- If the teacher wrote or circled a total for the page (for example 7/11), the questions you return must add up to it.',
    '- marksAwarded and marksTotal are the teacher\'s own numbers read off the page: 5 and 10 from "5/10", or 3 and 4 from a "-1" beside a question printed as 4 marks. If a question\'s total is not written anywhere on the page, set marksTotal to 0 rather than guessing it.',
    '- One step per deduction the teacher marked, not one per line of working. A single "-1" is one step worth 1 mark.',
    '- In each step, marksTotal is the size of that deduction and marksAwarded is 0. The steps of a question must add up to exactly marksTotal minus marksAwarded for that question.',
    '- "text" is what the student actually wrote at that step, copied as closely as the handwriting allows. If the teacher crossed out or underlined one line, that line is the step.',
    '- "note" says why the teacher\'s mark is right: what is wrong with that step, in plain words a Class 9 student can use. Never write "the teacher marked it wrong"; say what is wrong.',
    '- "fix" says how to do that step correctly: the rule, the formula or the order of operations, in one or two sentences. Show the correct method rather than the final answer, and do not write out the whole solution for the student.',
    '- "kind": "slip" is a habit (a sign dropped, a unit missing, a number miscopied, arithmetic with the right method); "gap" is knowledge (the wrong formula, a missing definition, a method that does not apply).',
    '- "concept" is the idea the step tests, at most 4 words, lowercase, and the same label for the same idea: "sign convention", "parallel combination".',
    '- "box" is the rectangle around that question\'s whole answer on this page, in fractions of the image width and height (0 to 1, from the top left). Tight around that answer, not the whole page.',
    '- If a number or a mark is genuinely unreadable, do not guess it: say in that step\'s note what could not be read.',
    '- If the page carries no teacher\'s marks at all, return {"questions":[],"notes":"no teacher\'s marks are visible on this page"}.',
    '- If the page is too dark, blurred or angled to read the marks, return {"questions":[],"notes":"the marks could not be read: say what is wrong with the photo"}.'
  ].filter(Boolean);
  let prompt = head.join('\n');
  if (body.fixNote) prompt += '\n\nYour previous reply had these problems: ' + String(body.fixNote).slice(0, MAX_FIX_NOTE) + '. Correct them and return the whole JSON again.';
  return prompt;
}

function schemePrompt() {
  return [
    'You are reading an exam question paper, and its marking scheme if the page has one.',
    'Return JSON only, in exactly this shape:',
    '{"questions":[{"number":"Q1","text":"the question as printed","marks":2,"scheme":"how the marks split, one line per step, e.g. 1 mark: statement. 1 mark: formula."}]}',
    'Rules:',
    '- Copy the question text as printed. Keep it to one or two sentences; drop the sub-parts into the scheme lines.',
    '- marks is the number printed for that question. If no number is printed, count the marks the scheme adds up to.',
    '- scheme is the marking scheme for that question if the paper shows one, one line per step, each line starting with the marks it carries.',
    '- If the page shows questions but no scheme, leave scheme as an empty string.',
    '- If a question number is printed, keep it exactly.',
    '- Do not invent questions that are not on the page.'
  ].join('\n');
}

function practicePrompt(body) {
  const topic = String(body.topic || '').slice(0, 120);
  const marks = Math.max(1, Math.min(6, Math.round(Number(body.marks) || 2)));
  const avoid = String(body.avoid || '').slice(0, 400);
  return [
    'You are a CBSE examiner writing one practice question.',
    'Sub-topic: ' + topic + '.',
    body.subject ? 'Subject: ' + String(body.subject).slice(0, 60) + '.' : '',
    body.chapter ? 'Chapter: ' + String(body.chapter).slice(0, 80) + '.' : '',
    'It is worth ' + marks + ' marks.',
    avoid ? 'The student has already seen this question, so do not repeat it: ' + avoid : '',
    'Return JSON only, in exactly this shape:',
    '{"text":"the question, one or two sentences","marks":' + marks + ',"scheme":"one line per step, each starting with the marks it carries, e.g. 1 mark: statement. 1 mark: substitution."}',
    'Rules:',
    '- Test the same sub-topic, not a neighbouring one.',
    '- Be answerable in ' + Math.round(marks * 1.5) + ' minutes on paper, with no calculator beyond simple arithmetic.',
    '- The scheme must add up to exactly ' + marks + ' marks.',
    '- No diagrams, no data tables, no parts (a)/(b): one question, one answer.'
  ].filter(Boolean).join('\n');
}

/* RankPulse's examiner. These rules are the same ones the app's gemini.js uses when a
   student brings their own key: if you change one, change both. The app sends the chapter,
   the topic list and the conversation so far; the prompt is built here, never passed in. */
function vivaConcepts(body) {
  return (Array.isArray(body && body.concepts) ? body.concepts : [])
    .filter(c => typeof c === 'string' && c.trim())
    .slice(0, MAX_CONCEPTS)
    .map(c => String(c).trim().slice(0, MAX_CONCEPT_CHARS));
}

function vivaPrompt(body) {
  const chapter = String((body && body.chapter) || 'Science').slice(0, MAX_CHAPTER_CHARS);
  const concepts = vivaConcepts(body);
  const lines = [
    'You are RankPulse, an oral examiner for a school student.',
    'Chapter: ' + chapter + '.',
    'Rules:',
    '1. Ask exactly one question at a time, under 40 words.',
    '2. After the student answers, do not give the answer and do not praise. Probe the weakest part of what they actually said: why did you assume that, explain the mechanism, what happens if that fails.',
    '3. If two answers in a row are strong, ask something harder. If the student misses, step down to an easier question on the same idea.',
    '4. Never repeat a question already asked in this conversation.',
    '5. Stay inside the chapter.',
    '6. You are speaking, not writing. No lists, no markdown, no headings.'
  ];
  if (concepts.length) {
    lines.push('7. Every question must be about one of these chapter topics: ' + concepts.join('; ') + '.');
    lines.push('8. In the "concept" field, copy one line from rule 7 exactly, character for character, and it must be the topic your question is about. Not a rewording, not a summary, not a different topic from the list.');
  }
  lines.push('Reply with JSON only, in this shape: {"question": "...", "kind": "question" | "pushback", "concept": "..."}');
  lines.push('kind is "pushback" when you are probing the previous answer, "question" when you are starting a new idea.');
  return lines.join('\n');
}

function vivaTranscript(history) {
  if (!Array.isArray(history) || !history.length) return 'This is the start of the session. Ask your first question.';
  return history.slice(-MAX_TURNS).map(function (turn, i) {
    const q = String((turn && turn.question) || '').slice(0, MAX_VIVA_QUESTION_CHARS);
    const a = String((turn && turn.answer) || '(no answer)').slice(0, MAX_ANSWER_CHARS);
    return 'Q' + (i + 1) + ': ' + q + '\nA' + (i + 1) + ': ' + a;
  }).join('\n\n');
}

/* A reply without a question in it is no use to the app, so it counts as unparseable and
   gets the same second attempt a broken JSON reply gets. */
function normaliseVivaTurn(data) {
  if (!data || typeof data.question !== 'string' || !data.question.trim()) return null;
  return {
    question: data.question.trim().slice(0, MAX_VIVA_QUESTION_CHARS),
    kind: data.kind === 'pushback' ? 'pushback' : 'question',
    concept: typeof data.concept === 'string' ? data.concept.trim().slice(0, MAX_CONCEPT_CHARS) : ''
  };
}

function vivaTurn(prompt, model, deadline) {
  return textTurn(prompt, model, deadline, normaliseVivaTurn);
}

/* A marking reply: a list of credits, or nothing usable. */
function normaliseMarkReply(parsed) {
  if (!parsed || !Array.isArray(parsed.credited)) return null;
  return parsed;
}

/* The app scores an answer against one of the chapter's topics. If the model
   names a topic in its own words, or names none, the score lands on nothing and
   the student sees an empty bar after a real answer. So the label is snapped to
   the chapter's own wording here, and the question decides when the label gives
   nothing away. This cannot tell a valid topic from the wrong valid topic: that
   is the model marking the answer against its ideas, which comes next. */
function words(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(Boolean)
    .map(w => (w.length > 4 && /ies$/.test(w) ? w.slice(0, -3) + 'y'
      : w.length > 4 && /ing$/.test(w) ? w.slice(0, -3)
      : w.length > 4 && /ed$/.test(w) ? w.slice(0, -2)
      : w.length > 3 && /s$/.test(w) && !/ss$/.test(w) ? w.slice(0, -1) : w));
}

function bestTopic(text, concepts) {
  const said = words(text);
  if (!said.length) return null;
  let best = null;
  let bestScore = 0;
  concepts.forEach((concept) => {
    const name = words(concept);
    if (!name.length) return;
    const hits = name.filter(w => said.indexOf(w) !== -1).length;
    const score = hits / name.length;
    if (score > bestScore) { bestScore = score; best = concept; }
  });
  return { concept: best, score: bestScore };
}

function snapVivaConcept(turn, concepts, question) {
  if (!turn) return turn;
  const label = String(turn.concept || '').trim();
  if (!concepts.length) return turn;
  const exact = concepts.filter(c => c.toLowerCase() === label.toLowerCase())[0];
  if (exact) return Object.assign({}, turn, { concept: exact });
  const fromLabel = bestTopic(label, concepts);
  if (fromLabel && fromLabel.score >= 0.5) return Object.assign({}, turn, { concept: fromLabel.concept });
  const fromQuestion = bestTopic(question, concepts);
  if (fromQuestion && fromQuestion.score >= 0.34) return Object.assign({}, turn, { concept: fromQuestion.concept });
  return turn;
}

/* Marking one answer against the ideas the chapter says a full answer carries.
   The model may only credit an idea it can quote, and the quote is checked here
   against the answer the student actually gave. A mark without a quote that
   really appears is thrown away, so a model cannot award credit for something
   the student never said. The score itself is arithmetic the app does. */
function vivaMarkPrompt(body, ideas) {
  const concept = String((body && body.concept) || '').slice(0, MAX_CONCEPT_CHARS);
  const answer = String((body && body.answer) || '').slice(0, MAX_ANSWER_CHARS);
  return [
    'You are marking one spoken answer in a school oral exam.',
    'Topic: ' + concept + '.',
    'The ideas a full answer to this topic carries:',
    ideas.map((idea, i) => (i + 1) + '. ' + idea).join('\n'),
    'The student said:',
    '"' + answer + '"',
    'For every idea above, decide whether the student said it, in their own words.',
    'Rules:',
    '1. Credit an idea only if the student said it. An idea that is implied, half-said, or that you think they meant does not count.',
    '2. When you credit an idea, copy the exact words from the student\'s answer that carry it, character for character, into "quote". The quote must be words they actually said, not your paraphrase.',
    '3. When you do not credit an idea, leave "quote" empty.',
    '4. Use the idea numbers given above. Do not invent ideas.',
    'Reply with JSON only, in this shape: {"credited":[{"idea":1,"quote":"the student\'s own words"}]}'
  ].join('\n');
}

function flatten(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/* The guard. A credited idea survives only if its quote is really in the answer. */
function checkQuotes(reply, ideas, answer) {
  const said = flatten(answer);
  const credited = [];
  const rejected = [];
  const list = (reply && Array.isArray(reply.credited)) ? reply.credited : [];
  list.forEach((item) => {
    const index = Number(item && item.idea) - 1;
    const quote = String((item && item.quote) || '').trim();
    const idea = ideas[index];
    if (!idea) { rejected.push({ why: 'no such idea', quote }); return; }
    if (credited.some((c) => c.idea === idea)) return;
    if (!quote) { rejected.push({ idea, why: 'no quote' }); return; }
    if (flatten(quote).length < 3) { rejected.push({ idea, why: 'quote too short', quote }); return; }
    if (said.indexOf(flatten(quote)) === -1) { rejected.push({ idea, why: 'quote not in the answer', quote }); return; }
    /* The quote goes back with the idea: the app checks it again itself, and the
       summary shows it as the evidence for that concept. */
    credited.push({ idea, quote });
  });
  return { credited, rejected };
}

/* One turn: the chosen model first, the other one second. Same shape as callWithFallback,
   but the first model is the student's choice from the two aliases rather than fixed. */
async function textTurn(prompt, model, deadline, validate) {
  const check = validate || normaliseVivaTurn;
  const first = VIVA_MODELS.indexOf(model) >= 0 ? model : MODEL;
  const order = [first, first === MODEL ? FALLBACK_MODEL : MODEL];
  const waits = [400, 1100];
  let last = null;
  for (let n = 0; n < order.length; n += 1) {
    if (deadline - Date.now() < MIN_ATTEMPT_MS) {
      const out = new Error('out of time');
      out.status = 504;
      out.exhausted = true;
      throw out;
    }
    try {
      const data = await callGeminiTextOnce(prompt, order[n], deadline, {
        timeoutMs: n === 0 ? VIVA_FIRST_TIMEOUT_MS : UPSTREAM_TIMEOUT_MS
      });
      const turn = check(data);
      if (!turn) {
        const bad = new Error('reply did not have what we asked for');
        bad.unparseable = true;
        throw bad;
      }
      return turn;
    } catch (e) {
      last = e;
      const transient = e.unparseable || !e.status || e.status === 429 || e.status >= 500;
      if (!transient || n >= order.length - 1) throw e;
      if (deadline - Date.now() - waits[n] < MIN_ATTEMPT_MS) {
        const out = new Error('out of time');
        out.status = 504;
        out.exhausted = true;
        throw out;
      }
      await new Promise((r) => setTimeout(r, waits[n]));
    }
  }
  throw last;
}

/* ---------- upstream ---------- */

function parseJson(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch (e) { /* fall through */ }
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e2) { /* fall through */ } }
  return null;
}

function callGeminiOnce(prompt, imageDataUrl, model, deadline) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(imageDataUrl || '');
  if (!m) return Promise.reject(Object.assign(new Error('bad image'), { status: 400 }));
  const gen = { temperature: 0, responseMimeType: 'application/json' };
  /* The fallback model thinks by default, which is slower than we can afford here. */
  if (model && model !== MODEL) gen.thinkingConfig = { thinkingBudget: 0 };
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: m[1], data: m[2] } }] }],
    generationConfig: gen
  };
  const url = ENDPOINT + encodeURIComponent(model || MODEL) + ':generateContent';
  const ctrl = new AbortController();
  const wanted = (model && model !== MODEL) ? FALLBACK_TIMEOUT_MS : UPSTREAM_TIMEOUT_MS;
  const until = (typeof deadline === 'number' && isFinite(deadline)) ? deadline : (Date.now() + wanted);
  const budget = Math.max(MIN_ATTEMPT_MS, Math.min(wanted, until - Date.now() - 400));
  const timer = setTimeout(() => ctrl.abort(), budget);
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify(body),
    signal: ctrl.signal
  }).then(async (r) => {
    clearTimeout(timer);
    const text = await r.text();
    if (!r.ok) {
      const err = new Error('upstream ' + r.status);
      err.status = r.status;
      err.body = text;
      throw err;
    }
    const json = JSON.parse(text);
    const cand = (json.candidates || [])[0] || {};
    const parts = ((cand.content || {}).parts || []).filter(p => p.text);
    const out = parts.map(p => p.text).join('');
    const parsed = parseJson(out);
    if (!parsed) {
      const err = new Error('unparseable reply');
      err.unparseable = true;
      throw err;
    }
    return parsed;
  }).catch((e) => { clearTimeout(timer); throw e; });
}

function callGeminiTextOnce(prompt, model, deadline, opts) {
  const o = opts || {};
  const wanted = o.timeoutMs || UPSTREAM_TIMEOUT_MS;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.4, responseMimeType: 'application/json' }
  };
  const url = ENDPOINT + encodeURIComponent(model || MODEL) + ':generateContent';
  const ctrl = new AbortController();
  const until = (typeof deadline === 'number' && isFinite(deadline)) ? deadline : (Date.now() + wanted);
  const budget = Math.max(MIN_ATTEMPT_MS, Math.min(wanted, until - Date.now() - 400));
  const timer = setTimeout(() => ctrl.abort(), budget);
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify(body),
    signal: ctrl.signal
  }).then(async (r) => {
    clearTimeout(timer);
    const text = await r.text();
    if (!r.ok) { const err = new Error('upstream ' + r.status); err.status = r.status; err.body = text; throw err; }
    const json = JSON.parse(text);
    const cand = (json.candidates || [])[0] || {};
    const out = ((cand.content || {}).parts || []).filter(p => p.text).map(p => p.text).join('');
    const parsed = parseJson(out);
    if (!parsed) { const err = new Error('unparseable reply'); err.unparseable = true; throw err; }
    return parsed;
  }).catch((e) => { clearTimeout(timer); throw e; });
}

/* Transient upstream failures are the network's, not the paper's: a 5xx (503 means the
   model is out of capacity), a dropped connection, or a reply that was not JSON. Retry,
   then fall back to the second model, and only then give up. A 4xx is never retried. */
function callWithFallback(fn, prompt, extra, attempt, deadline) {
  const n = attempt || 0;
  const model = n === 0 ? MODEL : FALLBACK_MODEL;   // one try on the fast model, then the other one
  const left = () => (deadline || Infinity) - Date.now();
  if (left() < MIN_ATTEMPT_MS) {
    const e = new Error('out of time');
    e.status = 504;
    e.exhausted = true;
    return Promise.reject(e);
  }
  return fn(prompt, extra, model, deadline).catch((e) => {
    const transient = e.unparseable || !e.status || e.status === 429 || e.status >= 500;
    if (n >= 2 || !transient) throw e;
    const waits = [400, 1100];
    if (left() - waits[n] < MIN_ATTEMPT_MS) {
      const out = new Error('out of time');
      out.status = 504;
      out.exhausted = true;
      throw out;
    }
    return new Promise((r) => setTimeout(r, waits[n])).then(() => callWithFallback(fn, prompt, extra, n + 1, deadline));
  });
}

function callGemini(prompt, imageDataUrl, deadline) {
  return callWithFallback(callGeminiOnce, prompt, imageDataUrl, 0, deadline);
}

function callGeminiText(prompt, deadline) {
  /* callWithFallback calls fn(prompt, extra, model, deadline). The text call has no image,
     so the extra slot is skipped here instead of shifting the model and the deadline into
     the wrong parameters, which made the abort timer fire on the first tick. */
  return callWithFallback(function (p, _extra, model, dl) {
    return callGeminiTextOnce(p, model, dl);
  }, prompt, undefined, 0, deadline);
}

/* ---------- request handling ---------- */

function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    const b = req.body;
    if (typeof b === 'string') return Promise.resolve(b);
    if (Buffer.isBuffer(b)) return Promise.resolve(b.toString('utf8'));
    return Promise.resolve(JSON.stringify(b));
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function checkQuestions(qs) {
  if (!Array.isArray(qs) || !qs.length) return 'no questions';
  if (qs.length > MAX_QUESTIONS) return 'too many questions';
  for (const q of qs) {
    if (!q || typeof q.text !== 'string' || q.text.length > MAX_QUESTION_CHARS) return 'bad question';
    if (q.scheme && String(q.scheme).length > MAX_SCHEME_CHARS) return 'scheme too long';
    const marks = Number(q.marks);
    if (!isFinite(marks) || marks < 0 || marks > 100) return 'bad marks';
  }
  return null;
}

async function handle(req, res, route) {
  const origin = req.headers.origin;
  cors(res, origin);

  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

  if (req.method === 'GET' && (route === '/health' || route === '/')) {
    /* Health carries nothing private (a build id, the model name and the caps), and a browser
       has to be able to read it to say which code is answering. */
    res.setHeader('Access-Control-Allow-Origin', '*');
    return send(res, 200, {
      ok: true,
      model: MODEL,
      build: BUILD,
      key: KEY ? 'set' : 'missing',
      limits: { perIpPerHour: PER_IP_PER_HOUR, perIpPerDay: PER_IP_PER_DAY, globalPerDay: GLOBAL_PER_DAY, maxImageChars: MAX_IMAGE_CHARS, vivaPerIpPerHour: VIVA_PER_IP_PER_HOUR, vivaPerIpPerDay: VIVA_PER_IP_PER_DAY, maxVivaBytes: MAX_VIVA_BYTES, vivaFirstTimeoutMs: VIVA_FIRST_TIMEOUT_MS, maxMarkIdeas: MAX_MARK_IDEAS },
      used: dayCount
    });
  }

  if (req.method !== 'POST' || (route !== '/api/mark' && route !== '/api/scheme' && route !== '/api/practice' && route !== '/api/review' && route !== '/api/viva' && route !== '/api/viva-mark')) {
    return send(res, 404, { ok: false, error: 'not found' });
  }

  if (!KEY) return send(res, 503, { ok: false, error: 'The marking service is not configured.' });

  /* Every route below shares one deadline, so a slow upstream ends in a JSON answer
     from this function instead of the host's error page after sixty seconds. */
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  const ip = ipOf(req);
  const isViva = route === '/api/viva' || route === '/api/viva-mark';
  const r = isViva
    ? rateOk(ip, vivaHits, VIVA_PER_IP_PER_HOUR, VIVA_PER_IP_PER_DAY)
    : rateOk(ip);
  if (!r.ok) {
    return send(res, 429, {
      ok: false,
      scope: r.why,
      error: isViva
        ? 'The free examiner service is busy right now.'
        : 'The free marking service is busy right now. Press "Load the sample sheet" and it marks itself in one click, so you can see the whole flow, or add your own free key in settings and mark this sheet straight away.'
    });
  }
  if (!globalOk()) {
    return send(res, 429, {
      ok: false,
      scope: 'global',
      error: isViva
        ? 'The free examiner service is busy right now: it answers a fixed number of turns a day so it can stay free.'
        : 'The free marking service is busy right now: it marks a fixed number of pages a day so it can stay free. Press "Load the sample sheet" to see the whole flow working in one click, or add your own free key in settings and mark this sheet straight away.'
    });
  }

  let body;
  try {
    const raw = await readBody(req);
    if (raw.length > MAX_BODY_BYTES) return send(res, 413, { ok: false, error: 'That page is too large. Try a photo under 2 MB, or a smaller PDF.' });
    if (route === '/api/viva' && raw.length > MAX_VIVA_BYTES) return send(res, 413, { ok: false, error: 'That conversation is too long for the free service.' });
    body = JSON.parse(raw);
  } catch (e) {
    return send(res, e.code === 413 ? 413 : 400, { ok: false, error: e.code === 413 ? 'That page is too large. Try a photo under 2 MB, or a smaller PDF.' : 'bad json' });
  }

  if (route === '/api/practice') {
    if (!body || typeof body.topic !== 'string' || !body.topic.trim()) return send(res, 400, { ok: false, error: 'no topic' });
    try {
      const data = await callGeminiText(practicePrompt(body), deadline);
      const text = String((data && data.text) || '').slice(0, 500);
      if (!text) return send(res, 502, { ok: false, error: 'The service could not write a question just now.' });
      return send(res, 200, { ok: true, data: { text: text, marks: Math.max(1, Math.min(6, Math.round(Number((data && data.marks) || body.marks) || 2))), scheme: String((data && data.scheme) || '').slice(0, 900) } });
    } catch (e) {
      console.log('practice failed', e && e.name, e && e.status, e && e.message, e && e.body ? String(e.body).slice(0, 160) : '');
      const slow = e && (e.exhausted || e.name === 'AbortError');
      const status = e && e.status === 429 ? 429 : slow ? 504 : 502;
      return send(res, status, { ok: false, error: status === 429 ? 'The free service is busy right now.' : slow ? 'The service is slow right now. The set runs on the original question instead.' : 'The service could not write a question just now.' });
    }
  }

  if (route === '/api/viva-mark') {
    const ideas = (Array.isArray(body && body.ideas) ? body.ideas : [])
      .filter(i => typeof i === 'string' && i.trim())
      .slice(0, MAX_MARK_IDEAS)
      .map(i => String(i).trim().slice(0, MAX_IDEA_CHARS));
    const answer = String((body && body.answer) || '').trim().slice(0, MAX_ANSWER_CHARS);
    if (!ideas.length || !answer) return send(res, 400, { ok: false, error: 'nothing to mark' });
    try {
      const reply = await textTurn(vivaMarkPrompt(body, ideas), body && body.model, deadline, normaliseMarkReply);
      const checked = checkQuotes(reply, ideas, answer);
      return send(res, 200, { ok: true, data: { credited: checked.credited, rejected: checked.rejected.length } });
    } catch (e) {
      const slow = e && (e.exhausted || e.name === 'AbortError');
      const status = e && e.status === 429 ? 429 : slow ? 504 : 502;
      const msg = status === 429 ? 'The free service is busy right now.'
        : slow ? 'The free service was slow and gave up waiting.'
        : 'The free service could not answer.';
      console.log('viva-mark failed', status, e && e.message);
      return send(res, status, { ok: false, error: msg });
    }
  }

  if (route === '/api/viva') {
    /* No image anywhere in this route: the examiner reads words, not a page. */
    const prompt = vivaPrompt(body) + '\n\n' + vivaTranscript(body && body.transcript) + '\n\nAsk the next question now. JSON only.';
    const topics = vivaConcepts(body);
    try {
      const turn = await vivaTurn(prompt, body && body.model, deadline);
      const data = snapVivaConcept(turn, topics, turn.question);
      return send(res, 200, { ok: true, data });
    } catch (e) {
      const slow = e && (e.exhausted || e.name === 'AbortError');
      const status = e && e.status === 429 ? 429 : slow ? 504 : 502;
      const msg = status === 429
        ? 'The free service is busy right now.'
        : slow ? 'The free service was slow and gave up waiting.'
        : 'The free service could not answer.';
      console.log('viva failed', status, e && e.name, e && e.status, e && e.message, e && e.body ? String(e.body).slice(0, 160) : '');
      return send(res, status, { ok: false, error: msg });
    }
  }

  const image = body && body.image;
  if (typeof image !== 'string' || image.length > MAX_IMAGE_CHARS) {
    return send(res, 400, { ok: false, error: 'That image is too large for the free service. Try a smaller photo.' });
  }

  try {
    if (route === '/api/mark') {
      const bad = checkQuestions(body.questions);
      if (bad) return send(res, 400, { ok: false, error: bad });
      const data = await callGemini(markPrompt(body), image, deadline);
      return send(res, 200, { ok: true, data });
    }
    if (route === '/api/review') {
      /* No questions to check: the teacher's marks on the page are the only scheme. */
      const data = await callGemini(reviewPrompt(body), image, deadline);
      return send(res, 200, { ok: true, data });
    }
    const data = await callGemini(schemePrompt(), image, deadline);
    return send(res, 200, { ok: true, data });
  } catch (e) {
    const slow = e.exhausted || e.name === 'AbortError';
    const status = e.status === 429 ? 429 : e.status === 400 ? 400 : slow ? 504 : 502;
    const msg = e.status === 429
      ? 'The free model quota is used up for now. The app still works on the sample, and on your own key.'
      : slow ? 'The free service is slow right now and gave up waiting. Press mark again in a moment; it usually goes through on the second try.'
      : 'The marking service could not answer. Press mark again, or use the sample.';
    console.log('mark failed', status, e && e.message, e && e.body ? String(e.body).slice(0, 200) : '');
    return send(res, status, { ok: false, error: msg });
  }
}

module.exports = { handle, MODEL, KEY, LIMITS: { PER_IP_PER_HOUR, PER_IP_PER_DAY, GLOBAL_PER_DAY, MAX_IMAGE_CHARS, MAX_BODY_BYTES, VIVA_PER_IP_PER_HOUR, VIVA_PER_IP_PER_DAY, MAX_VIVA_BYTES, VIVA_FIRST_TIMEOUT_MS, MAX_MARK_IDEAS } };
