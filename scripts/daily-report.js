/* Nightly job: daily site tracker report + one combined PDF per day for MEWP inspections and harness checks.
   Run by .github/workflows/daily-report.yml.
   1. Daily tracker report: the same PDF as the tracker's "Daily report (PDF)" button, for each finished day not yet sent.
   2. Daily files: every MEWP inspection of a day in one PDF (MEWP Inspections/MEWP_<date>.pdf) and every harness check in
      another (Harness Inspections/Harness_<date>.pdf), each with an index page. Phones still upload each report on its own,
      into "<type> Inspections/Individual reports/<yyyy-mm>". A day's file is rebuilt when a late report for it comes in.
   GitHub often starts scheduled runs hours late, so every run works out which days are due instead of trusting the clock.
   Logs only counts, never names: this repository and its job logs are public. */
process.env.TZ = process.env.TZ || 'Europe/London';
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const PdfPrinter = require('pdfmake');
const { PDFDocument } = require('pdf-lib');
const R = require('../report.js');

const pad2 = n => String(n).padStart(2, '0');
const iso = d => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
const addDays = (s, n) => { const d = new Date(s + 'T12:00:00'); d.setDate(d.getDate() + n); return iso(d); };
const dmy = s => s.slice(8, 10) + '/' + s.slice(5, 7) + '/' + s.slice(0, 4);
const hhmm = t => { const d = new Date(t); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const CHUNK = 180000;
const DAY_DONE_HOUR = Number(process.env.DAY_DONE_HOUR || 22);       // a day counts as finished from 22:00 London time
const BUNDLE_START = process.env.BUNDLE_START || '2026-12-14';      // days before this were combined once by hand
const BUNDLE_LOOKBACK = Number(process.env.BUNDLE_LOOKBACK || 7);   // late reports up to this many days back rebuild that day's file
const TRACKER_MAX = Number(process.env.TRACKER_MAX || 3);           // most tracker reports caught up in one run (each one reads 14 days of data)
const TYPES = { mewp: { folder: 'MEWP Inspections', prefix: 'MEWP', title: 'MEWP Daily Inspections' }, harness: { folder: 'Harness Inspections', prefix: 'Harness', title: 'Harness Inspection Register' } };

function logos() {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const get = name => { const m = app.match(new RegExp('const ' + name + ' = "(data:image/png;base64,[^"]+)"')); return m ? m[1] : null; };
  return { okee: get('LOGO_OKEE'), win: get('LOGO_WIN') };
}
let _printer = null;
function printer() {
  if (_printer) return _printer;
  const ctx = {};
  new Function(fs.readFileSync(require.resolve('pdfmake/build/vfs_fonts.js'), 'utf8')).call(ctx);
  const f = n => Buffer.from(ctx.pdfMake.vfs[n], 'base64');
  return (_printer = new PdfPrinter({ Roboto: { normal: f('Roboto-Regular.ttf'), bold: f('Roboto-Medium.ttf'), italics: f('Roboto-Italic.ttf'), bolditalics: f('Roboto-MediumItalic.ttf') } }));
}
function toBuffer(def) {
  return new Promise((resolve, reject) => {
    const doc = printer().createPdfKitDocument(def); const chunks = [];
    doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); doc.end();
  });
}
async function post(flowUrl, body) {
  let status = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { const res = await fetch(flowUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); status = res.status; if (res.ok) return { ok: true, status }; }
    catch (e) { status = 0; }
    if (attempt < 3) await new Promise(r => setTimeout(r, 5000 * attempt));
  }
  return { ok: false, status };
}

/* ---------- 1. daily tracker report ---------- */
async function trackerReport(db, date, config, flowUrl) {
  const from = addDays(date, -13);
  const all = async q => (await q.get()).docs.map(d => ({ id: d.id, ...d.data() }));
  const [people, mewps, subs, excused] = await Promise.all([
    all(db.collection('people')), all(db.collection('mewps')),
    all(db.collection('submissions').where('date', '>=', from).where('date', '<=', date)),
    all(db.collection('excused').where('date', '>=', from).where('date', '<=', date))
  ]);
  const data = { people, mewps, subs, excused };
  const summary = R.summary(data, date), fileName = R.fileName(date, config);
  console.log(`Tracker report ${date}: harness ${summary.harnessDone}/${summary.harnessExpected}, MEWP ${summary.mewpDone}/${summary.mewpExpected}, reports ${summary.reports}, failed checks ${summary.fails}${summary.closed ? ', site closed' : ''}`);
  const pdf = await toBuffer(R.dailyReportDoc(data, date, { config, logos: logos(), generatedBy: 'Automatic nightly report', flowConfigured: !!flowUrl }));
  const b64 = pdf.toString('base64');
  let uploaded = false;
  if (flowUrl) {
    const r = await post(flowUrl, { fileName, folder: 'Daily Tracker Reports', formType: 'Daily Site Tracker Report', date, project: config.project || '', projectNo: config.projectNo || '',
      names: '', failCount: summary.fails, language: 'en', submittedAt: new Date().toISOString(), contentBase64: b64 });
    uploaded = r.ok; console.log(uploaded ? '  sent to SharePoint.' : '  SharePoint flow answered ' + r.status + '.');
  }
  // save on the tracker (in pieces, like submitted reports)
  const parts = Math.ceil(b64.length / CHUNK) || 1; const batch = db.batch();
  for (let i = 0; i < parts; i++) {
    const ref = db.collection('dailyReports').doc(i ? date + '~' + i : date);
    batch.set(ref, i ? { data: b64.slice(i * CHUNK, (i + 1) * CHUNK), part: i, date } : { date, fileName, at: Date.now(), by: 'Automatic nightly report', summary, uploaded, parts, data: b64.slice(0, CHUNK) });
  }
  await batch.commit();
  console.log(`  saved ${fileName} (${Math.round(pdf.length / 1024)} KB) on the tracker.`);
  return !flowUrl || uploaded;
}

/* ---------- 2. one combined PDF per day and type ---------- */
async function loadPdf(db, id) {
  const head = await db.collection('pdfs').doc(id).get(); if (!head.exists) return null;
  const h = head.data(); let data = h.data || '';
  for (let i = 1; i < (h.parts || 1); i++) { const p = await db.collection('pdfs').doc(id + '~' + i).get(); if (!p.exists) return null; data += p.data().data; }
  return Buffer.from(data, 'base64');
}
function indexDoc(type, date, rows, config, logo, firstPage) {
  const T = TYPES[type];
  const head = type === 'mewp' ? ['#', 'Time', 'MEWP', 'Operator', 'Spotter', 'Failed checks', 'Page'] : ['#', 'Time', 'Name(s)', 'Harnesses', 'Failed checks', 'Page'];
  const cell = (t, o = {}) => ({ text: String(t == null ? '' : t), fontSize: 8, ...o });
  const body = [head.map(h => cell(h, { bold: true, fillColor: '#E8EEF4' }))].concat(rows.map((r, i) => {
    const s = r.sub, fails = s.failCount ? { text: String(s.failCount), color: '#C0281B', bold: true, fontSize: 8 } : cell('0', { color: '#5A626C' });
    const page = r.pages ? cell(firstPage[i]) : cell('-', { color: '#C0281B', bold: true });
    const time = s.date && s.date !== date ? { stack: [cell(hhmm(s.at)), cell('dated ' + dmy(s.date), { color: '#C0281B', fontSize: 6.5 })] } : cell(hhmm(s.at));
    return type === 'mewp' ? [cell(i + 1), time, cell(s.mewpLabel), cell(s.operatorName), cell(s.spotterName), fails, page]
      : [cell(i + 1), time, cell((s.names || []).join(', ')), cell(s.harnessCount || (s.names || []).length || ''), fails, page];
  }));
  const fails = rows.reduce((n, r) => n + (r.sub.failCount || 0), 0), missing = rows.filter(r => !r.pages).length;
  const proj = [config.project, config.projectNo].filter(Boolean).join(' · ');
  return {
    pageSize: 'A4', pageMargins: [36, 36, 36, 36], defaultStyle: { font: 'Roboto', fontSize: 9 },
    content: [
      { columns: [logo ? { image: logo, width: 44 } : { text: '' }, { stack: [{ text: T.title, fontSize: 15, bold: true }, { text: DAYS[new Date(date + 'T12:00:00').getDay()] + ' ' + dmy(date) + (proj ? ' · ' + proj : ''), color: '#5A626C' }], margin: [10, 4, 0, 0] }] },
      { text: `${rows.length} report${rows.length === 1 ? '' : 's'} in this file, in the order they were submitted on this day. Where the date typed on a report is different, it is shown in red under the time. ${fails ? fails + ' failed check' + (fails === 1 ? '' : 's') + '.' : 'No failed checks.'}${missing ? ` ${missing} report${missing === 1 ? ' is' : 's are'} not in the database and could not be added (shown with - in the Page column).` : ''}`, margin: [0, 12, 0, 8] },
      { table: { headerRows: 1, widths: type === 'mewp' ? [16, 44, '*', '*', '*', 40, 28] : [16, 44, '*', 44, 40, 28], body }, layout: { hLineWidth: () => 0.5, vLineWidth: () => 0.5, hLineColor: () => '#B9C0C8', vLineColor: () => '#B9C0C8' } },
      { text: 'Made automatically by the Site Safety Checks app. Each report is also kept on its own in "Individual reports" and on the site tracker.', fontSize: 7, color: '#5A626C', margin: [0, 10, 0, 0] }
    ]
  };
}
async function buildBundle(db, type, date, subs, config, logo) {
  const rows = [];
  for (const sub of subs) { const buf = await loadPdf(db, sub.id); let doc = null; if (buf) { try { doc = await PDFDocument.load(buf, { ignoreEncryption: true }); } catch (e) { doc = null; } } rows.push({ sub, doc, pages: doc ? doc.getPageCount() : 0 }); }
  // the index can run over one page: make it, count its pages, then number the reports from there
  let idxPages = 1, idx = null;
  for (let pass = 0; pass < 3; pass++) {
    let p = idxPages + 1; const first = rows.map(r => { const n = p; p += r.pages; return n; });
    idx = await PDFDocument.load(await toBuffer(indexDoc(type, date, rows, config, logo, first)));
    if (idx.getPageCount() === idxPages) break; idxPages = idx.getPageCount();
  }
  const out = await PDFDocument.create();
  out.setTitle(TYPES[type].title + ' ' + dmy(date)); out.setAuthor('OKEE Electrics - Site Safety Checks');
  for (const pg of await out.copyPages(idx, idx.getPageIndices())) out.addPage(pg);
  for (const r of rows) if (r.doc) for (const pg of await out.copyPages(r.doc, r.doc.getPageIndices())) out.addPage(pg);
  return { pdf: Buffer.from(await out.save()), count: rows.length, missing: rows.filter(r => !r.doc).length, pages: out.getPageCount() };
}

async function main() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('The FIREBASE_SERVICE_ACCOUNT secret is missing. See README → Daily report.');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  const now = new Date(), today = iso(now);
  const lastDone = now.getHours() >= DAY_DONE_HOUR ? today : addDays(today, -1);   // the latest finished day
  const cfgSnap = await db.collection('config').doc('site').get();
  const config = cfgSnap.exists ? cfgSnap.data() : {};
  const flowUrl = String(config.flowUrl || '').trim();
  if (!flowUrl) console.log('No SharePoint upload link set in Site settings: reports are saved on the tracker only.');
  const stateRef = db.collection('config').doc('nightly');
  const stSnap = await stateRef.get(); const state = stSnap.exists ? stSnap.data() : {};
  const bundles = state.bundles || {};
  let problems = 0;

  // which days: manual runs take REPORT_DATE (one day, or a range "2026-12-01..2026-12-07"); WHAT = both | tracker | files
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const asked = (process.env.REPORT_DATE || '').trim(), what = (process.env.WHAT || 'both').trim();
  let trackerDays = [], fileDays = [], force = false;
  if (manual && asked) {
    const [a, b] = asked.split('..').map(s => s.trim()); const z = b || a;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(z) || a > z) throw new Error('REPORT_DATE must look like 2026-12-01 or 2026-12-01..2026-12-07');
    const days = []; for (let d = a; d <= z && days.length < 62; d = addDays(d, 1)) days.push(d);
    if (what !== 'files') trackerDays = days.slice(-TRACKER_MAX);
    if (what !== 'tracker') fileDays = days;
    force = true;
  } else if (manual) {
    if (what !== 'files') trackerDays = [lastDone];
    if (what !== 'tracker') fileDays = [lastDone];
    force = true;
  } else {
    const start = state.trackerLast ? addDays(state.trackerLast, 1) : lastDone;
    for (let d = start; d <= lastDone; d = addDays(d, 1)) trackerDays.push(d);
    if (trackerDays.length > TRACKER_MAX) { console.log(`${trackerDays.length} tracker reports missed; sending the last ${TRACKER_MAX} (run older days by hand).`); trackerDays = trackerDays.slice(-TRACKER_MAX); }
    let from = addDays(lastDone, -(BUNDLE_LOOKBACK - 1)); if (from < BUNDLE_START) from = BUNDLE_START;
    for (let d = from; d <= lastDone; d = addDays(d, 1)) fileDays.push(d);
  }

  // 1. tracker reports
  for (const d of trackerDays) {
    const ok = await trackerReport(db, d, config, flowUrl);
    if (!ok) { problems++; if (!manual) break; continue; }
    if (!manual && (!state.trackerLast || d > state.trackerLast)) { state.trackerLast = d; await stateRef.set({ trackerLast: d }, { merge: true }); }
  }

  // 2. daily combined files (only when SharePoint is set up)
  if (fileDays.length && flowUrl) {
    // a day's file holds the reports SUBMITTED that day (London time); the date typed on a report is sometimes wrong
    const t0 = new Date(fileDays[0] + 'T00:00:00').getTime(), t1 = new Date(addDays(fileDays[fileDays.length - 1], 1) + 'T00:00:00').getTime();
    const subs = (await db.collection('submissions').where('at', '>=', t0).where('at', '<', t1).get()).docs.map(d => ({ id: d.id, ...d.data() }));
    subs.forEach(s => { s.day = iso(new Date(s.at)); });
    const logo = logos().okee;
    for (const date of fileDays) for (const type of Object.keys(TYPES)) {
      const list = subs.filter(s => s.day === date && s.type === type).sort((a, b) => (a.at || 0) - (b.at || 0));
      if (!list.length) continue;
      const sig = list.map(s => s.id).sort().join(',');
      const key = date + '_' + type;
      if (!force && bundles[key] && bundles[key].sig === sig) continue;   // nothing new since the last file
      const b = await buildBundle(db, type, date, list, config, logo);
      const fileName = TYPES[type].prefix + '_' + date + '.pdf';
      const r = await post(flowUrl, { fileName, folder: TYPES[type].folder, formType: TYPES[type].title + ' (daily file)', date, project: config.project || '', projectNo: config.projectNo || '',
        names: '', failCount: list.reduce((n, s) => n + (s.failCount || 0), 0), language: 'en', submittedAt: new Date().toISOString(), contentBase64: b.pdf.toString('base64') });
      console.log(`Daily file ${fileName}: ${b.count} reports, ${b.pages} pages, ${Math.round(b.pdf.length / 1024)} KB${b.missing ? ', ' + b.missing + ' missing from the database' : ''} -> ${r.ok ? 'sent to SharePoint' : 'SharePoint flow answered ' + r.status}.`);
      if (r.ok) { bundles[key] = { sig, at: Date.now(), n: b.count }; await stateRef.set({ bundles: { [key]: bundles[key] } }, { merge: true }); }
      else problems++;
    }
    // forget records older than 40 days
    const old = Object.keys(bundles).filter(k => k.slice(0, 10) < addDays(today, -40));
    if (old.length) { const args = []; old.forEach(k => args.push(new admin.firestore.FieldPath('bundles', k), admin.firestore.FieldValue.delete())); await stateRef.update(...args); }
  }
  if (problems) process.exitCode = 1; // shows the run as failed so it gets noticed
}
main().catch(e => { console.error('Nightly job failed: ' + e.message); process.exit(1); });
