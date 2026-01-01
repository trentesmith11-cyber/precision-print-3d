// server.js
// Precision Print 3D — server with SMTP email sending and retry logging
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const bodyParser = require('body-parser');
const nodemailer = require('nodemailer');

const ADMIN_PASS = process.env.ADMIN_PASS || 'adminpass'; // change for production

const app = express();
const server = http.createServer(app);
const io = require('socket.io')(server);

app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));

const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Multer for STL uploads (accept .stl)
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, UPLOAD_DIR);
  },
  filename: function (req, file, cb) {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, unique + '-' + file.originalname);
  }
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowed = ['.stl'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) {
      return cb(new Error('Only .stl files are allowed'));
    }
    cb(null, true);
  },
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB
});

// Inventory file
const INVENTORY_FILE = path.join(__dirname, 'inventory.json');
if (!fs.existsSync(INVENTORY_FILE)) {
  fs.writeFileSync(INVENTORY_FILE, JSON.stringify([
    {
      "id": "premade-1",
      "title": "Phone Stand",
      "description": "Simple adjustable phone stand - PLA",
      "price": 9.99,
      "stock": 12,
      "image": ""
    },
    {
      "id": "premade-2",
      "title": "Cable Organizer",
      "description": "Desk cable organizer - PETG",
      "price": 4.50,
      "stock": 25,
      "image": ""
    }
  ], null, 2));
}

function readInventory() {
  const raw = fs.readFileSync(INVENTORY_FILE);
  return JSON.parse(raw);
}
function writeInventory(data) {
  fs.writeFileSync(INVENTORY_FILE, JSON.stringify(data, null, 2));
}

// --- Email setup ---
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : undefined;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const FROM_EMAIL = process.env.FROM_EMAIL || 'no-reply@precisionprint3d.com';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'owner@precisionprint3d.com';

// ensure logs dir
const LOGS_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });

let mailer;
if (SMTP_HOST && SMTP_PORT && SMTP_USER && SMTP_PASS) {
  mailer = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: {
      user: SMTP_USER,
      pass: SMTP_PASS
    }
  });
  mailer.verify().then(() => {
    console.log('SMTP transporter ready');
  }).catch(err => {
    console.warn('SMTP verification failed:', err.message);
  });
} else {
  console.warn('SMTP not configured (SMTP_HOST/PORT/USER/PASS). Emails will be logged to console and email logs.');
  mailer = {
    sendMail: async (opts) => {
      console.log('--- Mock email send ---');
      console.log(opts);
      console.log('--- End mock email ---');
      return Promise.resolve();
    }
  };
}

// Load HTML templates once
const templatesDir = path.join(__dirname, 'templates');
function loadTemplate(filename) {
  try {
    const full = path.join(templatesDir, filename);
    return fs.readFileSync(full, 'utf8');
  } catch (err) {
    console.warn('Template load failed:', filename, err.message);
    return '';
  }
}

const TEMPLATES = {
  upload_admin: loadTemplate('upload_admin.html'),
  upload_user: loadTemplate('upload_user.html'),
  custom_admin: loadTemplate('custom_admin.html'),
  custom_user: loadTemplate('custom_user.html')
};

function renderTemplate(template, data) {
  if (!template) return '';
  return template.replace(/{{\s*([a-zA-Z0-9_\.]+)\s*}}/g, (m, key) => {
    const val = key.split('.').reduce((o, k) => (o && o[k] !== undefined) ? o[k] : '', data);
    return String(val || '');
  });
}

// sendEmail with retries and logging (records full payload on failure for worker)
async function sendEmailWithRetry({ to, subject, text, html, maxRetries = 3 }) {
  const sendAttempt = async () => {
    return mailer.sendMail({
      from: FROM_EMAIL,
      to,
      subject,
      text,
      html
    });
  };

  let attempt = 0;
  let lastErr = null;
  while (attempt < maxRetries) {
    try {
      attempt++;
      await sendAttempt();
      const successLog = {
        at: new Date().toISOString(),
        to,
        subject,
        attempts: attempt
      };
      fs.appendFileSync(path.join(LOGS_DIR, 'email.log'), JSON.stringify(successLog) + '\n');
      return;
    } catch (err) {
      lastErr = err;
      const waitMs = Math.pow(2, attempt - 1) * 1000; // 1s,2s,4s...
      if (attempt < maxRetries) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    }
  }
  // if we get here, all attempts failed - log details including full payload so worker can retry
  const failureRecord = {
    at: new Date().toISOString(),
    to,
    subject,
    text: text || '',
    html: html || '',
    attempts: attempt,
    error: lastErr ? (lastErr.message || String(lastErr)) : 'unknown'
  };
  fs.appendFileSync(path.join(LOGS_DIR, 'email-failures.log'), JSON.stringify(failureRecord) + '\n');
  console.error('Email failed after retries:', failureRecord);
}

// Routes
app.post('/api/upload-stl', upload.single('stlFile'), async (req, res) => {
  try {
    const file = req.file;
    const notes = req.body.notes || '';
    const material = req.body.material || '';
    const size = req.body.size || '';
    const customerEmail = req.body.email || '';
    const orderId = uuidv4();
    const meta = {
      id: orderId,
      filename: file.filename,
      originalname: file.originalname,
      path: file.path,
      notes,
      material,
      size,
      customerEmail,
      receivedAt: new Date().toISOString()
    };
    const metaDir = path.join(__dirname, 'uploads', 'meta');
    if (!fs.existsSync(metaDir)) fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, orderId + '.json'), JSON.stringify(meta, null, 2));

    // Prepare links
    const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${encodeURIComponent(file.filename)}`;

    // Notify admin (HTML + text)
    const adminSubject = `New STL upload: ${orderId}`;
    const adminText = `A new STL file was uploaded.\n\nOrder ID: ${orderId}\nOriginal filename: ${file.originalname}\nFile URL: ${fileUrl}\nMaterial: ${material}\nSize/Notes: ${size}\nAdditional notes: ${notes}\nCustomer email: ${customerEmail || 'N/A'}\nReceived at: ${meta.receivedAt}`;
    const adminHtml = renderTemplate(TEMPLATES.upload_admin, {
      orderId, originalname: file.originalname, fileUrl, material, size, notes, customerEmail, receivedAt: meta.receivedAt, phone: '(386) 688-1781'
    });
    sendEmailWithRetry({ to: ADMIN_EMAIL, subject: adminSubject, text: adminText, html: adminHtml }).catch(() => {});

    // Send confirmation to customer if email provided (HTML + text)
    if (customerEmail) {
      const userSubject = `Precision Print 3D — Upload received (${orderId})`;
      const userText = `Hi,\n\nWe received your STL upload. Thank you!\n\nOrder ID: ${orderId}\nOriginal filename: ${file.originalname}\nMaterial: ${material}\nSize/Notes: ${size}\nAdditional notes: ${notes}\nWe will reach out if we need more details.\n\nThank you,\nPrecision Print 3D\nPhone: (386) 688-1781`;
      const userHtml = renderTemplate(TEMPLATES.upload_user, {
        orderId, originalname: file.originalname, material, size, notes, fileUrl, phone: '(386) 688-1781'
      });
      sendEmailWithRetry({ to: customerEmail, subject: userSubject, text: userText, html: userHtml }).catch(() => {});
    }

    // emit admin notice
    io.emit('admin-notice', { type: 'upload-stl', meta });

    res.json({ ok: true, orderId, meta });
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message });
  }
});

app.post('/api/custom-design', async (req, res) => {
  try {
    const { name, email, description, material, size } = req.body;
    if (!name || !email || !description) {
      return res.status(400).json({ ok: false, message: 'name, email and description are required' });
    }
    const id = uuidv4();
    const ordersDir = path.join(__dirname, 'orders');
    if (!fs.existsSync(ordersDir)) fs.mkdirSync(ordersDir, { recursive: true });
    const order = {
      id,
      name,
      email,
      description,
      material,
      size,
      createdAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(ordersDir, id + '.json'), JSON.stringify(order, null, 2));

    // Notify admin
    const adminSubject = `New custom design request: ${id}`;
    const adminText = `A new custom design request has been submitted.\n\nRequest ID: ${id}\nName: ${name}\nEmail: ${email}\nDescription: ${description}\nMaterial: ${material}\nSize/Notes: ${size}\nCreated at: ${order.createdAt}`;
    const adminHtml = renderTemplate(TEMPLATES.custom_admin, { id, name, email, description, material, size, createdAt: order.createdAt, phone: '(386) 688-1781' });
    sendEmailWithRetry({ to: ADMIN_EMAIL, subject: adminSubject, text: adminText, html: adminHtml }).catch(() => {});

    // Confirmation to customer
    const userSubject = `Precision Print 3D — Custom design request received (${id})`;
    const userText = `Hi ${name},\n\nThank you for your custom design request. We received the following details:\n\nRequest ID: ${id}\nDescription: ${description}\nMaterial: ${material}\nSize/Notes: ${size}\n\nWe will review your request and reach out to you at ${email} with a quote and timeline.\n\nThank you,\nPrecision Print 3D\nPhone: (386) 688-1781`;
    const userHtml = renderTemplate(TEMPLATES.custom_user, { id, name, description, material, size, phone: '(386) 688-1781' });
    sendEmailWithRetry({ to: email, subject: userSubject, text: userText, html: userHtml }).catch(() => {});

    // Optionally: emit to admin chat channel
    io.emit('admin-notice', { type: 'custom-design', order });

    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.get('/api/premade-designs', (req, res) => {
  const inventory = readInventory();
  res.json({ ok: true, inventory });
});

// Inventory management (admin)
function checkAdmin(req, res, next) {
  const pass = req.headers['x-admin-pass'] || req.query.admin_pass;
  if (pass !== ADMIN_PASS) {
    return res.status(401).json({ ok: false, message: 'Unauthorized (set ADMIN_PASS env variable)' });
  }
  next();
}

app.get('/api/inventory', checkAdmin, (req, res) => {
  res.json({ ok: true, inventory: readInventory() });
});

app.post('/api/inventory', checkAdmin, (req, res) => {
  const item = req.body;
  if (!item.title) return res.status(400).json({ ok: false, message: 'title required' });
  item.id = item.id || uuidv4();
  const inv = readInventory();
  inv.push(item);
  writeInventory(inv);
  res.json({ ok: true, item });
});

app.put('/api/inventory/:id', checkAdmin, (req, res) => {
  const id = req.params.id;
  const inv = readInventory();
  const idx = inv.findIndex(i => i.id === id);
  if (idx === -1) return res.status(404).json({ ok: false, message: 'not found' });
  inv[idx] = { ...inv[idx], ...req.body, id };
  writeInventory(inv);
  res.json({ ok: true, item: inv[idx] });
});

app.delete('/api/inventory/:id', checkAdmin, (req, res) => {
  const id = req.params.id;
  let inv = readInventory();
  inv = inv.filter(i => i.id !== id);
  writeInventory(inv);
  res.json({ ok: true });
});

// Serve uploads for admin (optional)
app.use('/uploads', express.static(UPLOAD_DIR));

// Socket.io chat
let chatHistory = [];
io.on('connection', (socket) => {
  socket.on('join', (payload) => {
    socket.username = payload?.username || 'Guest';
    socket.emit('chat-history', chatHistory.slice(-100));
  });
  socket.on('chat-message', (msg) => {
    const message = {
      id: uuidv4(),
      user: socket.username || 'Guest',
      text: msg.text,
      at: new Date().toISOString()
    };
    chatHistory.push(message);
    io.emit('chat-message', message);
    // persist to file
    const logLine = JSON.stringify(message) + '\n';
    fs.appendFile(path.join(__dirname, 'chat.log'), logLine, () => {});
  });
});

// Start server
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});