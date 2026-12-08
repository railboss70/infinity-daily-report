/* =====================================================================
 * supabase-client.js  (v3, matches 01_schema.sql ... 04_storage.sql)
 * Data layer for the Infinity Daily Report single-file app.
 *
 * Load it AFTER the supabase-js CDN tag and BEFORE the app's main <script>:
 *   <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
 *   <script src="supabase-client.js"></script>      (or paste this file into a <script> block)
 *
 * The app keeps its in-memory state object S (S.settings, S.dailies, S.invoices).
 * SB.loadAll() fills S from Supabase; SB.saveDaily() etc. write through.
 * localStorage stays as an optional offline cache (SB.cacheWrite / SB.cacheRead).
 * The publishable key is public by design. Row Level Security is what protects the data.
 * ===================================================================== */
(function () {
  const SUPABASE_URL = 'https://rabewvuifjhdvwgwdztg.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_6iNt5UGfFTGVDVmGVEQuUQ_F_Fg-Zn0';
  const LS_KEY = 'infinity_daily_v1';            // the app's existing localStorage key
  const CACHE_KEY = 'infinity_daily_cache_v3';   // offline cache written by this layer
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const sb = (typeof supabase !== 'undefined' && supabase.createClient)
    ? supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true } })
    : null;

  const SB = { client: sb, user: null, profile: null, jobs: [], codes: [], classes: [], employees: [], lastSettings: null };
  const num = v => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
  const fail = (what, error) => { if (error) { const e = new Error(what + ': ' + error.message); e.cause = error; throw e; } };

  // ---------- date helpers (Mon-Sun weeks named by their Sunday, same as the app) ----------
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  SB.weekEnd = s => { const d = parseD(s); d.setDate(d.getDate() + ((7 - d.getDay()) % 7)); return ymd(d); };

  // ---------- auth ----------
  SB.signUp = async (email, password, fullName) => {
    const { data, error } = await sb.auth.signUp({ email, password, options: { data: { full_name: fullName || email.split('@')[0] } } });
    fail('sign up', error); return data;
  };
  SB.signIn = async (email, password) => {
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    fail('sign in', error); SB.user = data.user; await SB.loadProfile(); return data;
  };
  SB.signOut = async () => { await sb.auth.signOut(); SB.user = null; SB.profile = null; };
  // The callback runs after the auth event, not inside it: calling Supabase from inside
  // onAuthStateChange can deadlock supabase-js (its auth lock is still held).
  SB.onAuth = cb => sb.auth.onAuthStateChange((event, session) => {
    setTimeout(async () => {
      SB.user = session ? session.user : null;
      try { if (SB.user) await SB.loadProfile(); else SB.profile = null; } catch (e) { console.warn(e); }
      cb(event, session, SB.profile);
    }, 0);
  });
  SB.getSession = async () => { const { data } = await sb.auth.getSession(); SB.user = data.session ? data.session.user : null; if (SB.user) await SB.loadProfile(); return data.session; };
  SB.loadProfile = async () => {
    const { data, error } = await sb.from('profiles').select('*').eq('id', SB.user.id).single();
    fail('profile', error); SB.profile = data; return data;
  };
  SB.isSupervisor = () => !!SB.profile && ['supervisor', 'admin'].includes(SB.profile.role);
  SB.saveProfile = async ({ rep, email }) => {
    const { error } = await sb.from('profiles').update({ default_rep_name: rep, send_to_email: email }).eq('id', SB.user.id);
    fail('save profile', error);
  };

  // ---------- reference data -> S.settings ----------
  // cost codes are per project: S.codesByJob[projectNumber] = [[code, description, type, work_order, applies_insurance], ...]
  SB.loadSettings = async () => {
    const [jobs, codes, classes, rates, emps, bs] = await Promise.all([
      sb.from('jobs').select('*').order('project_number'),
      sb.from('cost_codes').select('*').order('code'),
      sb.from('labor_classes').select('*').order('sort_order'),
      sb.from('current_class_rates').select('*'),
      sb.from('employees').select('*').order('full_name'),
      sb.from('billing_settings').select('*').single(),
    ]);
    [jobs, codes, classes, rates, emps, bs].forEach(r => fail('load reference data', r.error));
    SB.jobs = jobs.data; SB.codes = codes.data; SB.classes = classes.data; SB.employees = emps.data;
    const jobNum = Object.fromEntries(SB.jobs.map(j => [j.id, j.project_number]));
    const codesByJob = {};
    SB.codes.forEach(c => (codesByJob[jobNum[c.project_id]] ||= []).push([c.code, c.description, c.code_type, c.work_order, c.applies_insurance, c.id]));
    const first = rates.data[0] || {};
    const settings = {
      crew: SB.employees.map(e => ({ id: e.id, name: e.full_name, cls: e.default_class, active: e.active })),
      classes: classes.data.map(c => { const r = rates.data.find(x => x.class_code === c.code); return { cls: c.code, rate: r ? num(r.st_rate) : 0, ot: r ? num(r.ot_rate) : 0, perDiem: r ? num(r.per_diem_rate) : 0 }; }),
      otMult: first.st_rate ? Math.round(num(first.ot_rate) / num(first.st_rate) * 100) / 100 : 1.4,
      otAfter: num(bs.data.ot_after_hours), perDiem: num(first.per_diem_rate || 30), travelRate: num(bs.data.travel_rate),
      ins: num(bs.data.insurance_pct), nextInv: bs.data.next_invoice_number,
      jobs: SB.jobs.map(j => ({ num: j.project_number, name: j.name, _id: j.id })),
      codesByJob, writeIns: [],
      rep: (SB.profile && SB.profile.default_rep_name) || '', email: (SB.profile && SB.profile.send_to_email) || '',
    };
    SB.lastSettings = JSON.parse(JSON.stringify(settings));
    return settings;
  };

  // ---------- rates (supervisor/admin only; foremen read) ----------
  SB.loadRates = async () => { const { data, error } = await sb.from('current_class_rates').select('*'); fail('rates', error); return data; };
  SB.loadRateHistory = async () => { const { data, error } = await sb.from('class_rates').select('*').order('class_code').order('effective_from'); fail('rate history', error); return data; };
  // closes the open row the day before `effective`, inserts the new row, one transaction
  SB.addRateRaise = async (cls, st, ot, perDiem, effective, note) => {
    const { data, error } = await sb.rpc('add_rate_raise', { class_code: cls, new_st: st, new_ot: ot ?? null, new_per_diem: perDiem ?? null, effective, note: note || null });
    fail('add rate raise', error); return data;
  };
  SB.addRateRaiseAll = async (stIncrease, effective, otMult = 1.4, onlyClasses = null, note = null) => {
    const { data, error } = await sb.rpc('add_rate_raise_all', { st_increase: stIncrease, effective, ot_multiplier: otMult, only_classes: onlyClasses, note });
    fail('add rate raise all', error); return data;
  };

  // ---------- settings write-through (supervisor tables; foremen get an RLS error, which we surface) ----------
  const clean = o => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));
  SB.syncSettings = async settings => {
    const last = SB.lastSettings || { crew: [], jobs: [] };
    // crew
    for (const e of settings.crew) {
      if (!e.name || !e.name.trim()) continue;
      const row = { full_name: e.name.trim(), default_class: e.cls || null, active: !!e.active };
      if (!UUID.test(e.id)) {                                   // new row made by the app with a short id
        const { data, error } = await sb.rpc('save_employee', { p_id: null, p_name: row.full_name, p_class: row.default_class, p_active: row.active }); fail('add employee', error);
        const old = e.id; e.id = data; SB.remapEmployee && SB.remapEmployee(old, data);
      } else {
        const prev = last.crew.find(x => x.id === e.id);
        if (!prev || prev.name !== e.name || prev.cls !== e.cls || prev.active !== e.active) {
          const { error } = await sb.rpc('save_employee', { p_id: e.id, p_name: row.full_name, p_class: row.default_class, p_active: row.active }); fail('update employee', error);
        }
      }
    }
    for (const prev of last.crew) if (UUID.test(prev.id) && !settings.crew.some(e => e.id === prev.id)) {
      const { data, error } = await sb.from('employees').delete().eq('id', prev.id).select('id');
      if (error || !data || !data.length) await sb.rpc('save_employee', { p_id: prev.id, p_name: prev.name, p_class: prev.cls, p_active: false });   // has history, or not a supervisor: switch Off
    }
    // jobs (project numbers are text). A new job starts with the standard cost codes (copied by save_job).
    const newJobs = [];
    for (const j of settings.jobs) {
      if (!j.num || !String(j.num).trim()) continue;
      if (!j._id) {
        const { data, error } = await sb.rpc('save_job', { p_id: null, p_number: String(j.num).trim(), p_name: j.name || '' });
        fail('add job', error); j._id = data; newJobs.push(j);
        SB.jobs.push({ id: data, project_number: String(j.num).trim(), name: j.name || '' });
      } else {
        const prev = last.jobs.find(x => x._id === j._id);
        if (!prev || prev.num !== j.num || prev.name !== j.name) {
          const { error } = await sb.rpc('save_job', { p_id: j._id, p_number: String(j.num).trim(), p_name: j.name || '' }); fail('update job', error);
          const sj = SB.jobs.find(x => x.id === j._id); if (sj) { sj.project_number = String(j.num).trim(); sj.name = j.name || ''; }
        }
      }
    }
    if (newJobs.length) {
      const { data, error } = await sb.from('cost_codes').select('*').in('project_id', newJobs.map(j => j._id)).order('code'); fail('load new job codes', error);
      settings.codesByJob ||= {};
      for (const j of newJobs) settings.codesByJob[String(j.num).trim()] = data.filter(c => c.project_id === j._id).map(c => [c.code, c.description, c.code_type, c.work_order, c.applies_insurance, c.id]);
      SB.codes.push(...data);
    }
    // scalars
    const scal = { ot_after_hours: num(settings.otAfter), travel_rate: num(settings.travelRate), insurance_pct: num(settings.ins), next_invoice_number: settings.nextInv };
    const prevScal = { ot_after_hours: num(last.otAfter), travel_rate: num(last.travelRate), insurance_pct: num(last.ins), next_invoice_number: last.nextInv };
    if (SB.isSupervisor() && JSON.stringify(scal) !== JSON.stringify(prevScal)) {
      const { error } = await sb.from('billing_settings').update(scal).eq('singleton', true); fail('billing settings', error);
    }
    if (settings.rep !== last.rep || settings.email !== last.email) await SB.saveProfile({ rep: settings.rep, email: settings.email });
    SB.lastSettings = JSON.parse(JSON.stringify(settings));
  };

  // add a cost code (field write-in) to ONE project. Foremen may add labor write-ins; supervisors anything.
  SB.addCostCode = async (projectNumber, code, description, opts = {}) => {
    const job = SB.jobs.find(j => j.project_number === projectNumber); if (!job) throw new Error('unknown project ' + projectNumber);
    const row = { project_id: job.id, code: String(code).trim(), description: description || '', work_order: opts.workOrder || null,
                  code_type: opts.type || 'labor', is_write_in: !SB.isSupervisor() || opts.writeIn !== false, created_by: SB.user.id };
    const { data, error } = await sb.from('cost_codes').insert(row).select('*').single(); fail('add cost code', error);
    SB.codes.push(data); return data;
  };

  // ---------- dailies: DB rows <-> the app's S.dailies shape ----------
  // app daily: {id, date, job, crew:{empId:{lines:[{code,desc,hrs}], pd}}, travel, work[5], rep, sig, savedAt}
  SB.rowsToDailies = (sheets, codeById) => {
    const out = [];
    for (const ts of sheets) {
      const dates = new Set([...ts.timesheet_dailies.map(d => d.work_date), ...ts.timesheet_entries.map(e => e.work_date), ...ts.timesheet_day_crew.map(c => c.work_date)]);
      for (const date of [...dates].sort()) {
        const di = ts.timesheet_dailies.find(d => d.work_date === date);
        const crew = {};
        ts.timesheet_entries.filter(e => e.work_date === date).sort((a, b) => a.sort_order - b.sort_order).forEach(e => {
          const cc = codeById[e.cost_code_id] || {};
          (crew[e.employee_id] ||= { lines: [], pd: false }).lines.push({ code: cc.code || '', desc: cc.description || '', hrs: num(e.st_hours) + num(e.ot_hours), st: num(e.st_hours), ot: num(e.ot_hours) });
        });
        ts.timesheet_day_crew.filter(c => c.work_date === date).forEach(c => {
          const x = (crew[c.employee_id] ||= { lines: [], pd: false });
          x.pd = !!c.per_diem; x.travelDay = !!c.travel_day;
          x.pdCode = c.per_diem_cost_code_id ? (codeById[c.per_diem_cost_code_id] || {}).code : null;
        });
        out.push({
          id: di ? di.id : `${ts.id}|${date}`, tsId: ts.id, date, job: ts.jobs.project_number, crew,
          travel: di ? num(di.travel_hours) || '' : '', work: di && di.work ? di.work.slice() : ['', '', '', '', ''],
          rep: di ? di.rep_name || '' : '', sig: di ? di.signature_png || '' : '',
          savedAt: di ? Date.parse(di.saved_at) : 0, status: ts.status, owner: ts.created_by, invoice: ts.invoice_number || '', invoiceId: ts.invoice_id || null, pdfPath: di ? di.pdf_path : null,
          review: di ? (di.review_status || 'draft') : (['approved', 'invoiced'].includes(ts.status) ? 'approved' : 'draft'), reviewNote: di ? di.review_note || '' : '', weekNote: ts.review_note || '',
        });
      }
    }
    return out;
  };

  // Hours (timesheet_entries) and per diem (timesheet_day_crew) link to timesheet_employees, not straight
  // to timesheets, so the API can't nest them under a timesheet. Fetch them by timesheet id instead,
  // in pages of 1000 (the API's row limit), and attach them to each sheet.
  const fetchByTimesheet = async (table, ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      for (let from = 0; ; from += 1000) {
        const { data, error } = await sb.from(table).select('*').in('timesheet_id', chunk).order('id').range(from, from + 999);
        fail('load ' + table, error); out.push(...data);
        if (data.length < 1000) break;
      }
    }
    return out;
  };
  SB.loadDailies = async (fromDate) => {
    let q = sb.from('timesheets').select('id, job_id, week_ending, status, created_by, invoice_number, invoice_id, review_note, timesheet_dailies(*)').order('week_ending');
    if (fromDate) q = q.gte('week_ending', fromDate);
    const { data, error } = await q; fail('load timesheets', error);
    const ids = data.map(t => t.id);
    const [entries, dayCrew] = await Promise.all([fetchByTimesheet('timesheet_entries', ids), fetchByTimesheet('timesheet_day_crew', ids)]);
    const byTs = rows => rows.reduce((m, r) => ((m[r.timesheet_id] ||= []).push(r), m), {});
    const e = byTs(entries), c = byTs(dayCrew);
    const jobNum = Object.fromEntries(SB.jobs.map(j => [j.id, j.project_number]));
    data.forEach(t => { t.timesheet_entries = e[t.id] || []; t.timesheet_day_crew = c[t.id] || []; t.jobs = { project_number: jobNum[t.job_id] || '' }; });
    const codeById = Object.fromEntries(SB.codes.map(x => [x.id, x]));
    return SB.rowsToDailies(data, codeById);
  };

  SB.loadAll = async (S, fromDate) => {
    S.settings = await SB.loadSettings();
    S.dailies = await SB.loadDailies(fromDate);
    S.invoices = {};
    S.dailies.forEach(d => { if (d.invoice) S.invoices[SB.weekEnd(d.date) + '|' + d.job] = d.invoice; });
    try { await SB.refreshNextInv(S); } catch (e) { /* offline or not signed in: keep billing_settings value already in S.settings */ }
    SB.cacheWrite(S);
    return S;
  };

  // app daily -> save_timesheet_daily payload. Lines carry plain "hours": the database splits ST/OT at 40/week.
  // timesheet_id: when editing a saved daily, update that sheet (a supervisor can fix a foreman's daily in place).
  SB.dailyToPayload = (D, invoiceNumber) => ({
    timesheet_id: UUID.test(D.tsId || '') ? D.tsId : null,
    project_number: D.job, work_date: D.date, travel_hours: num(D.travel),
    work: (D.work || []).slice(0, 5), rep_name: D.rep || null, signature_png: D.sig || null,
    invoice_number: invoiceNumber || null,
    crew: Object.entries(D.crew).map(([empId, c]) => ({
      employee_id: empId, per_diem: !!c.pd, per_diem_cost_code: c.pdCode || null, travel_day: !!c.travelDay,
      lines: (c.lines || []).filter(l => l.code && num(l.hrs) > 0).map(l => ({ cost_code: l.code, hours: num(l.hrs) })),
    })).filter(c => c.lines.length || c.per_diem || c.travel_day),
  });

  // one atomic call: sheet + daily + crew + hours + per diem + travel, then OT recalculated for the week
  SB.saveDaily = async (D, invoiceNumber) => {
    const { data, error } = await sb.rpc('save_timesheet_daily', { p: SB.dailyToPayload(D, invoiceNumber) });
    fail('save daily', error);
    D.id = data.daily_id; D.tsId = data.timesheet_id; D.savedAt = Date.now();
    return data;
  };

  // reload one week from the database (picks up the OT split the database computed)
  SB.reloadWeek = async (S, weekEnding) => {
    const fresh = (await SB.loadDailies(weekEnding)).filter(d => SB.weekEnd(d.date) === weekEnding);
    S.dailies = S.dailies.filter(d => SB.weekEnd(d.date) !== weekEnding).concat(fresh);
    // keep the saved invoice numbers for this week in step with the database
    S.invoices ||= {};
    Object.keys(S.invoices).forEach(k => { if (k.startsWith(weekEnding + '|')) delete S.invoices[k]; });
    fresh.forEach(d => { if (d.invoice) S.invoices[weekEnding + '|' + d.job] = d.invoice; });
    SB.cacheWrite(S); return fresh;
  };

  SB.deleteDaily = async D => {
    if (!D.tsId) return;
    for (const t of ['timesheet_entries', 'timesheet_day_crew', 'timesheet_dailies']) {
      const { error } = await sb.from(t).delete().eq('timesheet_id', D.tsId).eq('work_date', D.date); fail('delete daily', error);
    }
    await sb.rpc('recalc_overtime', { p_week_ending: SB.weekEnd(D.date) });
    // If that was the sheet's last day, remove the now-empty sheet too (its crew rows go with it).
    const left = await Promise.all(['timesheet_dailies', 'timesheet_entries', 'timesheet_day_crew']
      .map(t => sb.from(t).select('id', { count: 'exact', head: true }).eq('timesheet_id', D.tsId)));
    if (left.every(r => !r.error && r.count === 0)) await sb.from('timesheets').delete().eq('id', D.tsId);
  };

  SB.submitTimesheet = async tsId => { const { error } = await sb.from('timesheets').update({ status: 'submitted' }).eq('id', tsId); fail('submit', error); };
  SB.approveTimesheet = async tsId => { const { error } = await sb.from('timesheets').update({ status: 'approved', review_note: null }).eq('id', tsId); fail('approve', error); };
  // Week sent back to the foreman with a note saying what to fix
  SB.sendBackWeek = async (tsId, note) => { const { error } = await sb.from('timesheets').update({ status: 'draft', review_note: note || null }).eq('id', tsId); fail('send back', error); };
  // One daily: action 'submit' (foreman), 'approve' or 'kickback' (supervisor; kickback needs a note)
  SB.reviewDaily = async (dailyId, action, note) => { const { data, error } = await sb.rpc('review_daily', { p_daily: dailyId, p_action: action, p_note: note || null }); fail(action, error); return data; };
  SB.rejectTimesheet = async tsId => { const { error } = await sb.from('timesheets').update({ status: 'draft' }).eq('id', tsId); fail('reject', error); };
  SB.listTimesheets = async (filter = {}) => {
    let q = sb.from('v_timesheet_totals').select('*').order('week_ending', { ascending: false });
    if (filter.status) q = q.eq('status', filter.status);
    if (filter.weekEnding) q = q.eq('week_ending', filter.weekEnding);
    const { data, error } = await q; fail('list timesheets', error); return data;
  };

  // ---------- weekly billing (database views; same math as the invoice) ----------
  SB.weeklyBilling = async weekEnding => {
    const [hdr, lines, pay] = await Promise.all([
      sb.from('v_invoice_preview').select('*').eq('week_ending', weekEnding),
      sb.from('v_invoice_preview_lines').select('*').eq('week_ending', weekEnding).order('sort_group').order('cost_code'),
      sb.from('v_employee_week_pay').select('*').eq('week_ending', weekEnding).order('class_code').order('full_name'),
    ]);
    [hdr, lines, pay].forEach(r => fail('weekly billing', r.error));
    return { headers: hdr.data, lines: lines.data, crew: pay.data };
  };
  SB.listInvoices = async () => { const { data, error } = await sb.from('invoices').select('*, invoice_lines(*), invoice_crew_lines(*)').order('invoice_date', { ascending: false }); fail('invoices', error); return data; };
  // Next unused invoice number (skips issued, void, and reserved numbers). Used by the Week tab.
  SB.peekNextInvoiceNumber = async () => {
    const { data, error } = await sb.rpc('peek_next_invoice_number', { p_from: null });
    fail('peek next invoice', error); return data;
  };
  SB.refreshNextInv = async S => {
    const n = await SB.peekNextInvoiceNumber();
    if (n && S && S.settings) { S.settings.nextInv = n; SB.cacheWrite(S); }
    return n;
  };
  // supervisor/admin. One invoice per job per week. Number comes from the yearly sequence (26-xx)
  // unless you pass invoiceNumber. Three jobs in one week = three invoices, three consecutive numbers.
  SB.issueInvoice = async (projectNumber, weekEnding, invoiceNumber, invoiceDate) => {
    const job = SB.jobs.find(j => j.project_number === projectNumber); if (!job) throw new Error('unknown project');
    const { data, error } = await sb.rpc('issue_invoice', { p_job_id: job.id, p_week_ending: weekEnding, p_invoice_number: invoiceNumber || null, p_invoice_date: invoiceDate || ymd(new Date()) });
    fail('issue invoice', error); return data;
  };
  // supervisor/admin. Issues every approved job for the week, consecutive numbers, in the order the sheets were created.
  SB.issueWeek = async (weekEnding, invoiceDate) => {
    const { data, error } = await sb.rpc('issue_invoices_for_week', { p_week_ending: weekEnding, p_invoice_date: invoiceDate || ymd(new Date()) });
    fail('issue week', error); return data;
  };
  SB.voidInvoice = async id => { const { error } = await sb.rpc('void_invoice', { p_invoice_id: id }); fail('void invoice', error); };

  // ---------- Storage (private bucket report-pdfs, path {user_id}/{daily_id}.pdf) ----------
  SB.uploadPdf = async (file, daily) => {
    if (!daily || !UUID.test(daily.id)) throw new Error('save the daily first');
    const path = `${daily.owner || SB.user.id}/${daily.id}.pdf`;
    const { error } = await sb.storage.from('report-pdfs').upload(path, file, { upsert: true, contentType: 'application/pdf' });
    fail('upload pdf', error);
    await sb.from('timesheet_dailies').update({ pdf_path: path }).eq('id', daily.id);
    daily.pdfPath = path; return path;
  };
  SB.uploadInvoiceFile = async (file, invoiceNumber, invoiceId, ext = 'pdf') => {
    const path = `${SB.user.id}/invoice-${invoiceNumber}.${ext}`;
    const { error } = await sb.storage.from('report-pdfs').upload(path, file, { upsert: true, contentType: file.type });
    fail('upload invoice file', error);
    if (ext === 'pdf' && invoiceId) await sb.from('invoices').update({ pdf_path: path }).eq('id', invoiceId);
    return path;
  };
  SB.signedUrl = async (path, seconds = 3600) => { const { data, error } = await sb.storage.from('report-pdfs').createSignedUrl(path, seconds); fail('signed url', error); return data.signedUrl; };

  // ---------- Realtime: supervisor screen refreshes when a foreman saves ----------
  SB.subscribe = onChange => sb.channel('infinity-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'timesheets' }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'timesheet_dailies' }, onChange)
    .subscribe();

  // ---------- offline cache (optional) ----------
  SB.cacheWrite = S => { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), S })); } catch (e) {} };
  SB.cacheRead = () => { try { const c = JSON.parse(localStorage.getItem(CACHE_KEY)); return c ? c.S : null; } catch (e) { return null; } };
  // Offline: show SB.cacheRead() read-only. Saves need a connection (no write queue in this demo).

  // ---------- one-time migration: localStorage -> Supabase, for the signed-in user ----------
  // Supervisor: creates missing jobs, employees and cost codes. Foreman: those must already exist; missing ones are reported.
  SB.migrateLocalStorage = async (log = console.log) => {
    const old = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (!old || !old.settings) { log('No local data found.'); return { dailies: 0 }; }
    await SB.loadSettings();
    const report = { dailies: 0, missing: [] };
    const sup = SB.isSupervisor();
    // jobs
    for (const j of old.settings.jobs) {
      if (!j.num || SB.jobs.some(x => x.project_number === String(j.num))) continue;
      if (!sup) { report.missing.push('job ' + j.num); continue; }
      const { data, error } = await sb.from('jobs').insert({ project_number: String(j.num), name: j.name || '' }).select('*').single(); fail('job', error); SB.jobs.push(data);
    }
    // employees (match on name, upper-cased like the app)
    const empMap = {};
    for (const e of old.settings.crew) {
      let hit = SB.employees.find(x => x.full_name.toUpperCase() === (e.name || '').toUpperCase());
      if (!hit && sup && e.name) {
        const { data, error } = await sb.from('employees').insert({ full_name: e.name, default_class: e.cls, active: e.active !== false }).select('*').single(); fail('employee', error);
        SB.employees.push(data); hit = data;
      }
      if (hit) empMap[e.id] = hit.id; else report.missing.push('employee ' + e.name);
    }
    // cost codes used by the old dailies, per project
    const ensureCode = async (jobNum, code, desc) => {
      const job = SB.jobs.find(j => j.project_number === String(jobNum)); if (!job) return;
      if (SB.codes.some(c => c.project_id === job.id && c.code === code)) return;
      const { data, error } = await sb.from('cost_codes').insert({ project_id: job.id, code, description: desc || '', is_write_in: true, created_by: SB.user.id }).select('*').single();
      if (error) { report.missing.push(`cost code ${code} on ${jobNum}`); return; }
      SB.codes.push(data);
    };
    for (const d of old.dailies) for (const c of Object.values(d.crew)) for (const l of c.lines) if (l.code) await ensureCode(d.job, l.code, l.desc);
    // dailies, oldest first
    for (const d of old.dailies.slice().sort((a, b) => a.date < b.date ? -1 : 1)) {
      const crew = {};
      for (const [oid, c] of Object.entries(d.crew)) if (empMap[oid]) crew[empMap[oid]] = c;
      const inv = (old.invoices || {})[SB.weekEnd(d.date) + '|' + d.job] || null;
      try { await SB.saveDaily({ ...d, crew }, inv); report.dailies++; } catch (e) { report.missing.push(`daily ${d.job} ${d.date}: ${e.message}`); }
    }
    log(`Migrated ${report.dailies} dailies.` + (report.missing.length ? ' Problems: ' + report.missing.join('; ') : ''));
    return report;
  };

  window.SB = SB;
  if (typeof module !== 'undefined') module.exports = SB;
})();
