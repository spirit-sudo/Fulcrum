require('dotenv').config();
const express = require('express');
const fetch = require('node-fetch');
const archiver = require('archiver');
const PDFDocument = require('pdfkit');
const path = require('path');
const { PassThrough } = require('stream');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';

// ─── Simple rate limiter ───────────────────────────────────────
const requestCounts = new Map();
function rateLimit(req, res, next) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const windowMs = 60 * 1000;
  const max = 10;
  const entry = requestCounts.get(ip) || { count: 0, start: now };
  if (now - entry.start > windowMs) { entry.count = 0; entry.start = now; }
  entry.count++;
  requestCounts.set(ip, entry);
  if (entry.count > max) return res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
  next();
}

// ════════════════════════════════════════════════════════════════
// ROUTE: GET /api/health
// ════════════════════════════════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({ ok: true, hasKey: !!ANTHROPIC_API_KEY });
});

// ════════════════════════════════════════════════════════════════
// ROUTE: POST /api/transcript   { url: "https://youtube.com/..." }
// Returns: { transcript, title, videoId, words }
// ════════════════════════════════════════════════════════════════
app.post('/api/transcript', rateLimit, async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'No URL provided.' });

  const videoId = extractVideoId(url);
  if (!videoId) return res.status(400).json({ error: 'Could not find a YouTube video ID in that URL.' });

  try {
    const { transcript, title } = await fetchYouTubeTranscript(videoId);
    const words = transcript.split(/\s+/).length;
    res.json({ transcript, title, videoId, words });
  } catch (err) {
    console.error('Transcript error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════
// ROUTE: POST /api/generate
// Body: { transcript, episodeTitle, creatorName }
// Returns: application/zip stream
// ════════════════════════════════════════════════════════════════
app.post('/api/generate', rateLimit, async (req, res) => {
  const { transcript, episodeTitle, creatorName } = req.body;

  if (!transcript || transcript.trim().length < 200) {
    return res.status(400).json({ error: 'Transcript is too short. Please provide at least 200 characters.' });
  }

  if (!ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'No ANTHROPIC_API_KEY set on the server. Add it in your Railway environment variables.' });
  }

  try {
    // 1. Preprocess
    const cleaned = preprocessTranscript(transcript);

    // 2. Heuristic extraction
    const candidates = extractCandidates(cleaned);

    // 3. LLM refine
    const data = await getLLMData(cleaned, candidates, episodeTitle, creatorName);

    // 4. Render markdown
    const toolStackMd   = renderToolStack(data, episodeTitle, creatorName);
    const checklistMd   = renderChecklist(data, episodeTitle, creatorName);
    const adaptationMd  = renderAdaptationPrompt(data, episodeTitle, creatorName);
    const adaptationTxt = adaptationMd.replace(/[#*_`]/g, '').replace(/---/g, '─'.repeat(40));
    const slug = makeSlug(data.episode_title_suggested || episodeTitle || 'episode');
    const readme = renderReadme(data, episodeTitle, creatorName, slug);

    // 5. Build PDFs
    const pdf1 = await buildPDF(`Tool & Resource Stack — ${data.episode_title_suggested || episodeTitle || 'Episode'}`, toolStackMd);
    const pdf2 = await buildPDF(`Execution Checklist — ${data.episode_title_suggested || episodeTitle || 'Episode'}`, checklistMd);
    const pdf3 = await buildPDF(`Custom Adaptation Prompt — ${data.episode_title_suggested || episodeTitle || 'Episode'}`, adaptationMd);

    // 6. Stream ZIP
    const zipName = `Fulcrum_Package_${slug}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
    res.setHeader('X-Episode-Title', encodeURIComponent(data.episode_title_suggested || episodeTitle || ''));
    res.setHeader('X-Tool-Count', (data.tools || []).length);
    res.setHeader('X-Checklist-Count', (data.checklist_sections || []).reduce((a, s) => a + s.items.length, 0));
    res.setHeader('X-Word-Count', cleaned.split(/\s+/).length);
    res.setHeader('X-Zip-Name', zipName);

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.pipe(res);
    archive.append(toolStackMd,   { name: '01_Tool_Resource_Stack.md' });
    archive.append(pdf1,          { name: '01_Tool_Resource_Stack.pdf' });
    archive.append(checklistMd,   { name: '02_Execution_Checklist.md' });
    archive.append(pdf2,          { name: '02_Execution_Checklist.pdf' });
    archive.append(adaptationMd,  { name: '03_Custom_Adaptation_Prompt.md' });
    archive.append(adaptationTxt, { name: '03_Custom_Adaptation_Prompt.txt' });
    archive.append(pdf3,          { name: '03_Custom_Adaptation_Prompt.pdf' });
    archive.append(readme,        { name: 'README.txt' });
    await archive.finalize();

  } catch (err) {
    console.error('Generate error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: `Generation failed: ${err.message}` });
    }
  }
});

// ════════════════════════════════════════════════════════════════
// YOUTUBE FETCHING (server-side — no CORS issues)
// ════════════════════════════════════════════════════════════════
function extractVideoId(url) {
  const patterns = [
    /(?:v=|\/v\/|youtu\.be\/|\/embed\/|\/shorts\/)([A-Za-z0-9_-]{11})/,
    /^([A-Za-z0-9_-]{11})$/,
  ];
  for (const p of patterns) {
    const m = url.trim().match(p);
    if (m) return m[1];
  }
  return null;
}

async function fetchYouTubeTranscript(videoId) {
  // Fetch the YouTube watch page pretending to be a browser
  const ytUrl = `https://www.youtube.com/watch?v=${videoId}&hl=en`;
  const pageResp = await fetch(ytUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    timeout: 15000,
  });

  if (!pageResp.ok) throw new Error(`YouTube returned ${pageResp.status}. The video may be unavailable.`);
  const html = await pageResp.text();

  if (!html || html.length < 1000) throw new Error('Got an empty page from YouTube.');

  // Extract title
  let title = '';
  const titleMatch = html.match(/"title":"([^"]{3,200})"/);
  if (titleMatch) {
    title = titleMatch[1]
      .replace(/\\u0026/g, '&').replace(/\\n/g, ' ')
      .replace(/\\"/g, '"').replace(/\\/g, '');
  }

  // Find caption tracks
  const captionMatch = html.match(/"captionTracks":\[(.+?)\](?=,?")/s);
  if (!captionMatch) {
    throw new Error(
      'No captions found for this video. ' +
      'Check that the video has captions turned on (the CC button). ' +
      'Auto-generated captions on English videos almost always work.'
    );
  }

  const tracksStr = '[' + captionMatch[1] + ']';
  const urlMatches  = [...tracksStr.matchAll(/"baseUrl":"([^"]+)"/g)];
  const langMatches = [...tracksStr.matchAll(/"languageCode":"([^"]+)"/g)];
  const kindMatches = [...tracksStr.matchAll(/"kind":"([^"]*?)"/g)];

  if (!urlMatches.length) throw new Error('Found caption data but could not read the caption URL.');

  // Prefer English ASR → English manual → first available
  let bestIdx = -1;
  for (let i = 0; i < langMatches.length; i++) {
    if ((langMatches[i]?.[1] || '').startsWith('en') && (kindMatches[i]?.[1] || '') === 'asr') {
      bestIdx = i; break;
    }
  }
  if (bestIdx === -1) {
    for (let i = 0; i < langMatches.length; i++) {
      if ((langMatches[i]?.[1] || '').startsWith('en')) { bestIdx = i; break; }
    }
  }
  if (bestIdx === -1) bestIdx = 0;

  const rawUrl = urlMatches[bestIdx][1]
    .replace(/\\u0026/g, '&').replace(/\\\//g, '/')
    .replace(/\\u003d/gi, '=').replace(/\\u003D/g, '=');
  const captionUrl = rawUrl + (rawUrl.includes('?') ? '&fmt=json3' : '?fmt=json3');

  // Fetch captions
  const capResp = await fetch(captionUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'en-US,en;q=0.9' },
    timeout: 10000,
  });
  if (!capResp.ok) throw new Error(`Could not fetch captions (${capResp.status}).`);
  const capText = await capResp.text();

  // Parse JSON3 format
  let transcript = '';
  try {
    const capData = JSON.parse(capText);
    const parts = [];
    for (const ev of (capData.events || [])) {
      if (!ev.segs) continue;
      const line = ev.segs.map(s => s.utf8 || '').join('').replace(/\n/g, ' ').trim();
      if (line) parts.push(line);
    }
    transcript = parts.join(' ').replace(/\s+/g, ' ').trim();
  } catch(e) {
    // XML fallback
    const parts = [];
    const re = /<text[^>]*>([\s\S]*?)<\/text>/g;
    let m;
    while ((m = re.exec(capText)) !== null) {
      const t = m[1]
        .replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>')
        .replace(/&apos;/g,"'").replace(/&#39;/g,"'").replace(/&#\d+;/g,'')
        .replace(/<[^>]+>/g,'').trim();
      if (t) parts.push(t);
    }
    transcript = parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  if (!transcript || transcript.length < 100) {
    throw new Error('Fetched captions but could not read the text. Try a different video or paste the transcript manually.');
  }

  return { transcript, title };
}

// ════════════════════════════════════════════════════════════════
// PREPROCESSING
// ════════════════════════════════════════════════════════════════
function preprocessTranscript(text) {
  const adPatterns = [
    /\b(leave|drop)\s+a\s+(five[\s-]star|5[\s-]star)\s+review[^.!?]*[.!?]/gi,
    /\bsubscribe\s+to\s+my\s+(channel|newsletter|podcast)[^.!?]*[.!?]/gi,
    /\blink\s+in\s+(the\s+)?(bio|description)[^.!?]*[.!?]/gi,
    /\bthis\s+(episode|video|podcast)\s+is\s+(sponsored|brought\s+to\s+you)[^.!?]*[.!?]/gi,
    /\buse\s+(my|the|our)\s+(code|link|promo)[^.!?]*[.!?]/gi,
    /\bfollow\s+(me|us)\s+on\s+(twitter|instagram|linkedin|tiktok)[^.!?]*[.!?]/gi,
    /\b(smash|hit)\s+the\s+(like|bell)\s+button[^.!?]*[.!?]/gi,
  ];
  let cleaned = text;
  adPatterns.forEach(p => { cleaned = cleaned.replace(p, ' '); });
  cleaned = cleaned.replace(/\[.*?\]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned;
}

// ════════════════════════════════════════════════════════════════
// HEURISTIC EXTRACTION
// ════════════════════════════════════════════════════════════════
const KNOWN_TOOLS = [
  'Notion','Airtable','Zapier','Make','HubSpot','Salesforce','Slack','Zoom','Loom',
  'Figma','Canva','Linear','Jira','Asana','ClickUp','Trello','GitHub','Webflow',
  'Framer','Bubble','Typeform','Calendly','Stripe','Shopify','ConvertKit','Mailchimp',
  'Beehiiv','Substack','ChatGPT','Claude','Midjourney','Perplexity','Cursor','VS Code',
  'Replit','Supabase','Firebase','Vercel','Railway','Postgres','MongoDB','Redis',
  'OpenAI','Anthropic','Gemini','LangChain','Pinecone','Descript','Riverside','Otter',
  'Notion AI','Jasper','Grammarly','Obsidian','Google Docs','Google Sheets',
  'Google Analytics','Mixpanel','Amplitude','Hotjar','Segment','PostHog','Clearbit',
  'Apollo','Clay','Instantly','Smartlead','Lemlist','Hunter','n8n','Retool',
  'AWS','GCP','Azure','Cloudflare','Twilio','SendGrid','Sentry','Intercom','Zendesk',
];

function extractCandidates(text) {
  const tools = new Set();
  const steps = [];
  const principles = [];

  KNOWN_TOOLS.forEach(t => {
    if (new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\b`, 'i').test(text)) tools.add(t);
  });

  const toolCtx = /(?:use|using|via|through|running|powered\s+by)\s+([A-Z][a-zA-Z0-9.]+(?:\s[A-Z][a-zA-Z]+)?)/g;
  let m;
  while ((m = toolCtx.exec(text)) !== null) {
    const n = m[1].trim();
    if (n.length > 2 && n.length < 35 && !/^(The|This|That|We|I|It|You|Our|My)\b/.test(n)) tools.add(n);
  }

  const stepPatterns = [
    /(?:^|\.\s+)((?:First|Second|Third|Then|Next|Finally)[,:]?\s+[^.!?]{15,}[.!?])/gim,
    /(?:Step\s+\d+[:.]\s*)([^.!?]{15,}[.!?])/gi,
    /(?:What\s+(?:I|we)\s+do\s+is[,:]?\s*)([^.!?]{15,}[.!?])/gi,
    /(?:Start\s+by[,:]?\s*)([^.!?]{15,}[.!?])/gi,
    /(?:\d+\.\s+)([A-Z][^.!?]{15,}[.!?])/gm,
  ];
  stepPatterns.forEach(p => {
    while ((m = p.exec(text)) !== null) {
      const s = m[1].trim();
      if (s.length > 20 && s.length < 300) steps.push(s);
    }
  });

  const principlePatterns = [
    /(?:The\s+key\s+(?:is|here\s+is)[,:]?\s*)([^.!?]{15,}[.!?])/gi,
    /(?:The\s+idea\s+is[,:]?\s*)([^.!?]{15,}[.!?])/gi,
    /(?:What\s+most\s+people\s+(?:miss|get\s+wrong)[,:]?\s*)([^.!?]{15,}[.!?])/gi,
    /(?:The\s+biggest\s+(?:mistake|lesson|insight)[,:]?\s*)([^.!?]{15,}[.!?])/gi,
  ];
  principlePatterns.forEach(p => {
    while ((m = p.exec(text)) !== null) {
      const s = m[1].trim();
      if (s.length > 20 && s.length < 300) principles.push(s);
    }
  });

  return { tools: Array.from(tools).slice(0,25), steps: [...new Set(steps)].slice(0,20), principles: [...new Set(principles)].slice(0,15) };
}

// ════════════════════════════════════════════════════════════════
// LLM
// ════════════════════════════════════════════════════════════════
const SYSTEM_PROMPT = `You are a precise content analyst. Extract structured information from podcast/webinar transcripts.
Rules: calm tone, no hype, no invented information. Only tools explicitly mentioned. Output only valid JSON, no markdown fences.`;

async function callClaude(messages) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 4000, system: SYSTEM_PROMPT, messages }),
    timeout: 60000,
  });
  if (!resp.ok) throw new Error(`Anthropic API error ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  return data.content.map(b => b.text || '').join('');
}

async function getLLMData(cleaned, candidates, episodeTitle, creatorName) {
  const excerpt = cleaned.slice(0, 6000);
  const userPrompt = `Analyze this transcript and produce a JSON object.
EPISODE TITLE: "${episodeTitle || 'Unknown'}"
CREATOR: "${creatorName || 'Unknown'}"
PRE-EXTRACTED CANDIDATES:
Tools: ${JSON.stringify(candidates.tools)}
Steps: ${JSON.stringify(candidates.steps.slice(0,8))}
Principles: ${JSON.stringify(candidates.principles.slice(0,6))}
TRANSCRIPT:
${excerpt}

Output ONLY this JSON (no markdown, no explanation):
{"episode_title_suggested":"string","core_ideas":["string"],"tools":[{"name":"string","use":"string"}],"checklist_sections":[{"title":"string","items":["string"]}],"custom_prompt":{"episode_core_ideas":["string"],"instructions":["string"],"context_fields":["string"],"output_requirements":["string"]}}

Rules: only tools from transcript, 3-5 checklist sections, 4-8 instructions referencing episode content, no generic filler.`;

  const messages = [{ role: 'user', content: userPrompt }];
  try {
    const raw = await callClaude(messages);
    try {
      return JSON.parse(raw.replace(/^```json\s*/i,'').replace(/^```\s*/i,'').replace(/\s*```$/,'').trim());
    } catch(e) {
      const fixed = await callClaude([...messages, { role:'assistant', content: raw }, { role:'user', content:'Output ONLY the corrected JSON object.' }]);
      return JSON.parse(fixed.replace(/^```json\s*/i,'').replace(/^```\s*/i,'').replace(/\s*```$/,'').trim());
    }
  } catch(e) {
    console.warn('LLM fallback:', e.message);
    return {
      episode_title_suggested: episodeTitle || 'Untitled Episode',
      core_ideas: candidates.principles.slice(0,5),
      tools: candidates.tools.slice(0,8).map(t => ({ name: t, use: `Mentioned in this episode.` })),
      checklist_sections: [
        { title: 'Key Steps', items: candidates.steps.slice(0,6) }
      ].filter(s => s.items.length),
      custom_prompt: { episode_core_ideas: candidates.principles.slice(0,4), instructions: candidates.steps.slice(0,5), context_fields: ['Industry','Role','Audience','Primary goal','Constraints'], output_requirements: ['Be specific','Reference episode concepts','Respect constraints'] }
    };
  }
}

// ════════════════════════════════════════════════════════════════
// MARKDOWN RENDERERS
// ════════════════════════════════════════════════════════════════
function renderToolStack(data, episodeTitle, creatorName) {
  const title = data.episode_title_suggested || episodeTitle || 'Untitled Episode';
  const creator = creatorName ? ` — ${creatorName}` : '';
  let md = `# Tool & Resource Stack\n\n**Source:** ${title}${creator}\n\n---\n\n`;
  if (data.tools && data.tools.length > 0) {
    md += `## Tools Mentioned\n\n`;
    data.tools.forEach(t => { md += `### ${t.name}\n\n${t.use}\n\n`; });
  } else {
    md += `*No tools were explicitly identified in this transcript.*\n\n`;
  }
  return md + `---\n\n*Generated by Fulcrum — Quiet Leverage*\n`;
}

function renderChecklist(data, episodeTitle, creatorName) {
  const title = data.episode_title_suggested || episodeTitle || 'Untitled Episode';
  const creator = creatorName ? ` — ${creatorName}` : '';
  let md = `# Execution Checklist\n\n**Source:** ${title}${creator}\n\n---\n\n`;
  if (data.checklist_sections && data.checklist_sections.length > 0) {
    data.checklist_sections.forEach(s => {
      md += `## ${s.title}\n\n`;
      s.items.forEach(item => { md += `- [ ] ${item}\n`; });
      md += '\n';
    });
  } else {
    md += `*No structured checklist could be extracted.*\n\n`;
  }
  return md + `---\n\n*Generated by Fulcrum — Quiet Leverage*\n`;
}

function renderAdaptationPrompt(data, episodeTitle, creatorName) {
  const title = data.episode_title_suggested || episodeTitle || 'Untitled Episode';
  const creator = creatorName ? ` — ${creatorName}` : '';
  const cp = data.custom_prompt || {};
  let md = `# Custom Adaptation Prompt\n\n**Source:** ${title}${creator}\n\n---\n\n`;
  md += `## How to Use\n\nFill in your context below, then paste everything from the divider onwards into any AI assistant.\n\n---\n\n`;
  md += `## Core Ideas from This Episode\n\n`;
  (cp.episode_core_ideas || data.core_ideas || []).forEach((idea, i) => { md += `${i+1}. ${idea}\n`; });
  md += `\n---\n\n## Your Context\n\n`;
  (cp.context_fields || ['Industry','Role','Audience','Primary goal','Constraints']).forEach(f => { md += `**${f}:** [fill in]\n`; });
  md += `\n---\n\n## Instructions for the AI\n\n`;
  (cp.instructions || []).forEach((inst, i) => { md += `${i+1}. ${inst}\n`; });
  md += `\n---\n\n## Output Requirements\n\n`;
  (cp.output_requirements || []).forEach(r => { md += `- ${r}\n`; });
  md += `\n---\n\n**Final instruction:** Be specific. Respect my constraints. Reference the episode ideas above. Avoid generic advice.\n\n`;
  return md + `---\n\n*Generated by Fulcrum — Quiet Leverage*\n`;
}

function renderReadme(data, episodeTitle, creatorName, slug) {
  const title = data.episode_title_suggested || episodeTitle || 'Untitled Episode';
  return `FULCRUM PACKAGE\n===============\nSource: ${title}${creatorName ? ' — ' + creatorName : ''}\nPackage ID: ${slug}\n\nWHAT'S INSIDE\n─────────────\n01_Tool_Resource_Stack.md / .pdf\n  Tools mentioned, one-line description each.\n\n02_Execution_Checklist.md / .pdf\n  Grouped checklist of steps from the episode.\n\n03_Custom_Adaptation_Prompt.md / .txt / .pdf\n  Fill-in-the-blank AI prompt built from the episode.\n\nSUGGESTED ORDER\n─────────────\n1. Read Tool Stack\n2. Work through Checklist\n3. Fill in Adaptation Prompt and use with any AI\n\nGenerated by Fulcrum — Quiet Leverage\n`;
}

function makeSlug(title) {
  return (title || 'episode').toLowerCase().replace(/[^a-z0-9\s-]/g,'').replace(/\s+/g,'-').replace(/-+/g,'-').slice(0,40).replace(/-$/,'') || 'episode';
}

// ════════════════════════════════════════════════════════════════
// PDF GENERATION (pdfkit — server side)
// ════════════════════════════════════════════════════════════════
function buildPDF(docTitle, markdown) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 60, size: 'LETTER' });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W = doc.page.width - 120;
    const footerY = doc.page.height - 40;

    function drawChrome(pageNum) {
      doc.fontSize(7).fillColor('#999').font('Courier')
        .text('FULCRUM — QUIET LEVERAGE', 60, 20, { width: W })
        .text(`${pageNum}`, 60, footerY, { width: W, align: 'right' });
      doc.moveTo(60, 28).lineTo(doc.page.width - 60, 28).strokeColor('#ddd').lineWidth(0.5).stroke();
      doc.moveTo(60, footerY - 6).lineTo(doc.page.width - 60, footerY - 6).stroke();
    }

    let pageNum = 1;
    drawChrome(pageNum);

    // Title
    doc.fontSize(18).font('Times-Bold').fillColor('#111').text(docTitle, 60, 48, { width: W });
    doc.moveDown(0.5);
    doc.moveTo(60, doc.y).lineTo(doc.page.width - 60, doc.y).strokeColor('#111').lineWidth(0.75).stroke();
    doc.moveDown(0.8);

    // Parse markdown lines
    const lines = markdown.split('\n');
    for (const line of lines) {
      const t = line.trim();
      if (!t) { doc.moveDown(0.3); continue; }

      // New page check
      if (doc.y > footerY - 40) {
        doc.addPage();
        pageNum++;
        drawChrome(pageNum);
        doc.y = 48;
      }

      if (t.startsWith('# ')) {
        // skip — already rendered as title
      } else if (t.startsWith('## ')) {
        doc.moveDown(0.4);
        doc.fontSize(12).font('Times-Bold').fillColor('#111').text(t.slice(3), { width: W });
        doc.moveDown(0.2);
      } else if (t.startsWith('### ')) {
        doc.fontSize(9).font('Courier-Bold').fillColor('#666').text(t.slice(4).toUpperCase(), { width: W });
        doc.moveDown(0.2);
      } else if (t.startsWith('- [ ] ')) {
        // Checkbox item
        const bx = 60, by = doc.y;
        doc.rect(bx, by, 8, 8).strokeColor('#999').lineWidth(0.5).stroke();
        doc.fontSize(10).font('Courier').fillColor('#222').text(t.slice(6), bx + 14, by, { width: W - 14 });
        doc.moveDown(0.25);
      } else if (t.startsWith('- ') || t.startsWith('* ')) {
        doc.fontSize(10).font('Courier').fillColor('#222').text('• ' + t.slice(2), 60, doc.y, { width: W });
        doc.moveDown(0.2);
      } else if (/^\d+\.\s/.test(t)) {
        doc.fontSize(10).font('Courier').fillColor('#222').text(t, 60, doc.y, { width: W });
        doc.moveDown(0.2);
      } else if (t === '---') {
        doc.moveDown(0.3);
        doc.moveTo(60, doc.y).lineTo(doc.page.width - 60, doc.y).strokeColor('#ddd').lineWidth(0.5).stroke();
        doc.moveDown(0.5);
      } else if (t.startsWith('**') && t.endsWith('**')) {
        doc.fontSize(9).font('Courier-Bold').fillColor('#555').text(t.replace(/\*\*/g,''), { width: W });
        doc.moveDown(0.2);
      } else {
        const clean = t.replace(/\*\*(.+?)\*\*/g,'$1').replace(/\*(.+?)\*/g,'$1');
        doc.fontSize(10).font('Courier').fillColor('#333').text(clean, { width: W });
        doc.moveDown(0.2);
      }
    }

    doc.end();
  });
}

// ════════════════════════════════════════════════════════════════
// START
// ════════════════════════════════════════════════════════════════
app.listen(PORT, () => {
  console.log(`Fulcrum running on http://localhost:${PORT}`);
  if (!ANTHROPIC_API_KEY) console.warn('⚠ ANTHROPIC_API_KEY not set — generation will fail until you add it.');
});
