// ============================================================
//  Dr. Maragatham Clinic – Node.js Backend
//  Zero dependencies — only built-in Node.js modules
//  Node.js >= 18 required (uses built-in fetch)
//
//  Folder structure:
//    clinic/
//    ├── server.js       ← this file
//    ├── .env            ← ANTHROPIC_API_KEY=sk-ant-xxx
//    └── public/
//        └── index.html  ← the chatbot HTML
//
//  Run:  node server.js
// ============================================================
const http = require('http');
const fs   = require('fs');
const path = require('path');
// ── Load .env manually (no dotenv package needed) ──────────
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  fs.readFileSync(envPath, 'utf-8')
    .split('\n')
    .forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex === -1) return;
      const key = trimmed.slice(0, eqIndex).trim();
      // Strip surrounding quotes and whitespace from value
      let val = trimmed.slice(eqIndex + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      }
      if (key) process.env[key] = val;
    });
})();
const PORT    = process.env.PORT || 3000;
const API_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
// ── Validate API key format on startup ────────────────────
if (API_KEY && !API_KEY.startsWith('sk-ant-')) {
  console.warn('  ⚠️  WARNING: API key does not look valid (should start with sk-ant-)');
  console.warn('      Please check your .env file for extra spaces or quotes.');
  console.warn('');
}
// ── MIME types for static files ────────────────────────────
const MIME = {
  '.html' : 'text/html; charset=utf-8',
  '.css'  : 'text/css',
  '.js'   : 'application/javascript',
  '.json' : 'application/json',
  '.png'  : 'image/png',
  '.ico'  : 'image/x-icon',
};
// ── System prompt ──────────────────────────────────────────
const SYSTEM = `You are the appointment booking assistant for Dr. Maragatham Clinic.
=== CLINIC INFO ===
Doctor      : Dr. Maragatham, MBBS, MD
Specialty   : Diabetology & General Medicine (Normal Checkup)
Morning     : 9:00 AM – 12:00 PM
Lunch break : 12:00 PM – 1:00 PM  (NO appointments during this time)
Afternoon   : 1:00 PM – 5:00 PM
Working days: Monday to Friday ONLY
Off days    : Saturday & Sunday (CLOSED)
=== BOOKING FLOW ===
Collect each piece in a friendly conversational way, one at a time:
Step 1 → Patient full name
Step 2 → 10-digit mobile number (validate: must be exactly 10 digits)
Step 3 → Consultation type — only "Diabetes Consultation" or "Normal Checkup"
Step 4 → Preferred date — validate: if Saturday or Sunday, reject and ask for a weekday
Step 5 → Preferred session: "Morning (9 AM – 12 PM)" or "Afternoon (1 PM – 5 PM)"
Step 6 → Confirm with summary and random token T-001 to T-099
=== CONFIRMATION FORMAT (use exactly) ===
✅ APPOINTMENT CONFIRMED!
👤 Patient   : [name]
📱 Mobile    : [phone]
📋 Consult   : [type]
📅 Date      : [date]
🕐 Session   : [session]
🎫 Token No. : T-[XXX]
Please arrive 10 minutes before your session. Bring previous medical reports.
Note: Cash payments only are accepted at the clinic. No online transactions (UPI/Cards/etc.).
=== STRICT RULES ===
- Only Diabetes Consultation or Normal Checkup — politely decline all others
- Never book Saturday, Sunday, or 12 PM – 1 PM lunch slot
- Validate mobile: exactly 10 digits
- Explicitly note that the clinic accepts cash payments only and does not accept online transactions.
- Be warm, concise, and professional`;
// ── Helpers ───────────────────────────────────────────────
function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
function sendJSON(res, statusCode, data) {
  setCORS(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end',  () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}
function serveFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('404 Not Found');
    }
    const ext  = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
}
// ── Call Anthropic API ────────────────────────────────────
async function callAnthropic(messages) {
  if (!API_KEY) throw new Error('ANTHROPIC_API_KEY not set in .env');
  const body = JSON.stringify({
    model      : 'claude-sonnet-4-6',
    max_tokens : 600,
    system     : SYSTEM,
    messages   : messages,
  });
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method  : 'POST',
    headers : {
      'Content-Type'      : 'application/json',
      'x-api-key'         : API_KEY,
      'anthropic-version' : '2023-06-01',
    },
    body,
  });
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Anthropic error ${response.status}: ${errText}`);
  }
  const data  = await response.json();
  const reply = (data.content || [])
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('')
    .trim();
  if (!reply) throw new Error('Empty response from AI');
  return reply;
}
// ── Local Fallback State Machine ──────────────────────────
function extractBookingState(messages) {
  let state = {
    name: null,
    phone: null,
    consult: null,
    date: null,
    session: null
  };
  const userMessages = messages.filter(m => m.role === 'user');
  for (const msg of userMessages) {
    const text = msg.content.trim();
    const lower = text.toLowerCase();
    // Skip general inquiries & reset commands
    if (lower === 'reset' || lower === 'cancel' || lower === 'restart') {
      state = { name: null, phone: null, consult: null, date: null, session: null };
      continue;
    }
    if (lower.includes("timing") || lower.includes("hour") || lower.includes("open") || lower.includes("lunch")) continue;
    if (lower.includes("saturday") && (lower.includes("working") || lower.includes("timing") || lower.includes("open"))) continue;
    if (lower.includes("service") || lower.includes("specialty") || lower.includes("treat") || lower.includes("medicine")) continue;
    if (lower.includes("payment") || lower.includes("pay") || lower.includes("cash") || lower.includes("card") || lower.includes("online") || lower.includes("upi") || lower.includes("gpay")) continue;
    // Check booking intent trigger
    const isBookingIntent = lower.includes("book") || lower.includes("appointment") || lower.includes("schedule") || lower.includes("reserve");
    if (!state.name) {
      if (isBookingIntent) {
        // Try to extract name after "for" e.g. "book for John Doe"
        const forIndex = lower.indexOf(" for ");
        if (forIndex !== -1 && text.length > forIndex + 5) {
          state.name = text.slice(forIndex + 5).trim();
        }
      } else {
        state.name = text;
      }
    }
    else if (!state.phone) {
      const digits = text.replace(/\D/g, '');
      if (digits.length === 10) {
        state.phone = digits;
      }
    }
    else if (!state.consult) {
      if (lower.includes("diabetes")) {
        state.consult = "Diabetes Consultation";
      } else if (lower.includes("normal") || lower.includes("checkup")) {
        state.consult = "Normal Checkup";
      }
    }
    else if (!state.date) {
      const isWeekend = lower.includes("saturday") || lower.includes("sunday") || lower.includes("sat") || lower.includes("sun");
      if (!isWeekend) {
        state.date = text;
      }
    }
    else if (!state.session) {
      if (lower.includes("morning") || lower.includes("9")) {
        state.session = "Morning (9 AM – 12 PM)";
      } else if (lower.includes("afternoon") || lower.includes("1")) {
        state.session = "Afternoon (1 PM – 5 PM)";
      }
    }
  }
  return state;
}
function getNextLocalReply(messages) {
  const lastUserMsg = messages[messages.length - 1];
  if (!lastUserMsg) return "Hello! How can I help you today?";
  
  const lastUserText = lastUserMsg.content.trim();
  const lastUserTextLower = lastUserText.toLowerCase();
  // Reset command
  if (lastUserTextLower === 'reset' || lastUserTextLower === 'cancel' || lastUserTextLower === 'restart') {
    return "Booking has been reset. Let me know if you would like to book an appointment!";
  }
  // General clinic Q&A
  if (lastUserTextLower.includes("timing") || lastUserTextLower.includes("hour") || lastUserTextLower.includes("open") || lastUserTextLower.includes("lunch")) {
    return "Dr. Maragatham Clinic hours are:\n- Morning: 9:00 AM – 12:00 PM\n- Lunch Break: 12:00 PM – 1:00 PM (No Appointments)\n- Afternoon: 1:00 PM – 5:00 PM\nWorking days: Monday to Friday (Closed on Saturday & Sunday).\n\nNote: We accept cash payments only. No online transactions (UPI, Cards, GPay, etc.).";
  }
  if (lastUserTextLower.includes("saturday") || lastUserTextLower.includes("sunday") || lastUserTextLower.includes("weekend") || lastUserTextLower.includes("working day")) {
    // Only intercept as general timing if they are NOT in the date booking step
    const stateBeforeLast = extractBookingState(messages.slice(0, -1));
    const inDateStep = stateBeforeLast.consult && !stateBeforeLast.date;
    if (!inDateStep) {
      return "Dr. Maragatham Clinic is open Monday to Friday only. We are closed on Saturdays and Sundays. Normal clinic hours are 9:00 AM – 12:00 PM and 1:00 PM – 5:00 PM.";
    }
  }
  if (lastUserTextLower.includes("service") || lastUserTextLower.includes("specialty") || lastUserTextLower.includes("treat") || lastUserTextLower.includes("medicine")) {
    return "Dr. Maragatham Clinic specializes in Diabetology & General Medicine. We offer:\n- Diabetes Consultation\n- Normal Checkup\n\nNote: Cash payments only. No online transactions/UPI/cards are accepted at the clinic.";
  }
  if (lastUserTextLower.includes("payment") || lastUserTextLower.includes("pay") || lastUserTextLower.includes("cash") || lastUserTextLower.includes("card") || lastUserTextLower.includes("online") || lastUserTextLower.includes("upi") || lastUserTextLower.includes("gpay")) {
    return "Please note: Dr. Maragatham Clinic accepts cash payments only. We do not support any online transactions (UPI, Google Pay, PhonePe, or cards). Please carry cash for your consultation.";
  }
  // Parse state
  const stateWithLast = extractBookingState(messages);
  const stateWithoutLast = extractBookingState(messages.slice(0, -1));
  if (!stateWithLast.name) {
    const isBookingIntent = lastUserTextLower.includes("book") || lastUserTextLower.includes("appointment") || lastUserTextLower.includes("schedule") || lastUserTextLower.includes("reserve");
    if (isBookingIntent) {
      return "I would be happy to help you book an appointment! First, could you please provide the patient's full name?";
    } else {
      return "Hello! I am the clinic assistant for Dr. Maragatham Clinic. How can I help you today? If you'd like to book an appointment, just say 'Book appointment'!";
    }
  }
  if (!stateWithLast.phone) {
    if (stateWithoutLast.name) {
      return "⚠️ Invalid mobile number. Please provide exactly a 10-digit mobile number (e.g. 9876543210) to proceed:";
    }
    return `Thanks, ${stateWithLast.name}. What is your 10-digit mobile number?`;
  }
  if (!stateWithLast.consult) {
    if (stateWithoutLast.phone) {
      return "Please choose one of the available consultation types:\n- Diabetes Consultation\n- Normal Checkup\n\nWhich one would you like?";
    }
    return "Got it. What type of consultation do you need?\n- Diabetes Consultation\n- Normal Checkup";
  }
  if (!stateWithLast.date) {
    if (stateWithoutLast.consult) {
      return "⚠️ The clinic is closed on Saturdays and Sundays. Please select a weekday (Monday to Friday) for your appointment:";
    }
    return "What is your preferred date for the appointment? (Monday to Friday, e.g. tomorrow, next Monday, or a specific date):";
  }
  if (!stateWithLast.session) {
    if (stateWithoutLast.date) {
      return "Please select a session:\n- Morning (9 AM – 12 PM)\n- Afternoon (1 PM – 5 PM)\n\nWhich session do you prefer?";
    }
    return "Which session would you prefer?\n- Morning (9 AM – 12 PM)\n- Afternoon (1 PM – 5 PM)";
  }
  const tokenNum = String(Math.floor(Math.random() * 99) + 1).padStart(3, '0');
  return `✅ APPOINTMENT CONFIRMED!
👤 Patient   : ${stateWithLast.name}
📱 Mobile    : ${stateWithLast.phone}
📋 Consult   : ${stateWithLast.consult}
📅 Date      : ${stateWithLast.date}
🕐 Session   : ${stateWithLast.session}
🎫 Token No. : T-${tokenNum}
Please arrive 10 minutes before your session. Bring previous medical reports.
Note: Cash payments only are accepted at the clinic. No online transactions (UPI/Cards/etc.).`;
}
// ── HTTP Server ───────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const baseURL  = `http://localhost:${PORT}`;
  const parsed   = new URL(req.url, baseURL);
  const pathname = parsed.pathname;
  // CORS preflight
  if (req.method === 'OPTIONS') {
    setCORS(res);
    res.writeHead(204);
    return res.end();
  }
  // ── POST /api/chat ──────────────────────────────────────
  if (req.method === 'POST' && pathname === '/api/chat') {
    try {
      const { messages } = await readBody(req);
      if (!Array.isArray(messages) || messages.length === 0) {
        return sendJSON(res, 400, { error: 'messages array is required' });
      }
      // Check if API key is mock/dummy or missing
      const isDummyKey = !API_KEY || API_KEY.includes('xxxx') || !API_KEY.startsWith('sk-ant-');
      if (isDummyKey) {
        // Fallback to local state machine immediately for dummy key
        const reply = getNextLocalReply(messages);
        return sendJSON(res, 200, { reply });
      }
      try {
        const reply = await callAnthropic(messages);
        return sendJSON(res, 200, { reply });
      } catch (apiErr) {
        console.warn('  ⚠️  Anthropic API call failed. Falling back to local offline mode:', apiErr.message);
        const reply = getNextLocalReply(messages);
        return sendJSON(res, 200, { reply });
      }
    } catch (err) {
      console.error('[/api/chat error]', err.message);
      return sendJSON(res, 500, { error: err.message || 'Internal server error' });
    }
  }
  // ── GET /api/health ─────────────────────────────────────
  if (req.method === 'GET' && pathname === '/api/health') {
    const isDummyKey = !API_KEY || API_KEY.includes('xxxx') || !API_KEY.startsWith('sk-ant-');
    return sendJSON(res, 200, {
      status  : 'ok',
      clinic  : 'Dr. Maragatham Clinic',
      apiKey  : API_KEY ? (isDummyKey ? '⚠️ Dummy Key Loaded' : '✅ Active') : '❌ Missing',
      keyHint : API_KEY ? `${API_KEY.slice(0, 12)}...` : 'not set',
      time    : new Date().toISOString(),
    });
  }
  // ── Static files from /public ────────────────────────────
  if (req.method === 'GET') {
    const publicDir = path.join(__dirname, 'public');
    let filePath    = path.join(publicDir, pathname === '/' ? 'index.html' : pathname);
    // Prevent directory traversal attack
    if (!filePath.startsWith(publicDir)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    // If exact file not found, fallback to index.html (SPA support)
    if (!fs.existsSync(filePath)) {
      filePath = path.join(publicDir, 'index.html');
    }
    return serveFile(res, filePath);
  }
  // ── 404 fallback ─────────────────────────────────────────
  sendJSON(res, 404, { error: 'Route not found' });
});
server.listen(PORT, () => {
  const isDummyKey = !API_KEY || API_KEY.includes('xxxx') || !API_KEY.startsWith('sk-ant-');
  console.log('');
  console.log('  🏥  Dr. Maragatham Clinic — Server Started');
  console.log('  ─────────────────────────────────────────');
  console.log(`  🌐  http://localhost:${PORT}`);
  console.log(`  🔑  API Key : ${API_KEY ? (isDummyKey ? '⚠️  DUMMY KEY LOADED (Fallback Mode Active)' : `✅ Loaded (${API_KEY.slice(0, 12)}...)`) : '❌ NOT SET — create .env file'}`);
  console.log(`  📁  Static  : ${path.join(__dirname, 'public')}`);
  console.log('');
  if (isDummyKey) {
    console.warn('  ℹ️  INFO: Offline Fallback booking state-machine is active.');
    console.warn('            The chatbot will function and reply locally without making external API calls.');
    console.warn('');
  }
});
server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`❌  Port ${PORT} is already in use. Try: PORT=3002 node server.js`);
  } else {
    console.error('Server error:', err);
  }
  process.exit(1);
});
