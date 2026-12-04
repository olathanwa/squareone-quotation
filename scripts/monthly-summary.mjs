// สรุปผลประกอบการรายเดือน — ใช้ส่งเข้าอีเมลทุกเดือน
//
// ใช้: node scripts/monthly-summary.mjs [YYYY-MM] [--html]
//   ไม่ใส่เดือน = เดือนที่แล้ว (เหมาะกับการรันต้นเดือน)
//   --html      = พิมพ์เป็น HTML สำหรับเนื้อหาอีเมล (ไม่ใส่ = ข้อความธรรมดา)
//
// ดึงข้อมูลจาก 2 ที่: แอปใบเสนอราคา (kv_store) และแอปรายงานตรวจบ้าน (ตาราง reports)
// แล้วคำนวณเป็น "ตัวเลขสรุป" อย่างเดียว ไม่พิมพ์ข้อมูลดิบของลูกค้าออกมา
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

const ROOT = path.join(homedir(), 'Desktop');
const arg = process.argv.find((a) => /^\d{4}-\d{2}$/.test(a));
const asHtml = process.argv.includes('--html');

// ---- เดือนที่จะสรุป (ดีฟอลต์ = เดือนที่แล้ว) ----
const now = new Date();
const d = arg ? new Date(`${arg}-01T00:00:00`) : new Date(now.getFullYear(), now.getMonth() - 1, 1);
const YM = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const TH_MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const MONTH_LABEL = `${TH_MONTHS[d.getMonth()]} ${d.getFullYear() + 543}`;

const baht = (n) => (Math.round(Number(n) || 0)).toLocaleString('th-TH');

// ---- เชื่อมต่อแอปใบเสนอราคา ----
const quotationSrc = readFileSync(path.join(ROOT, 'squareone-quotation/src/supabase.js'), 'utf8');
const qUrl = quotationSrc.match(/SUPABASE_URL = '([^']+)'/)[1];
const qKey = quotationSrc.match(/SUPABASE_KEY = '([^']+)'/)[1];
const sbQ = createClient(qUrl, qKey);

// ---- เชื่อมต่อแอปรายงานตรวจบ้าน ----
const envText = readFileSync(path.join(ROOT, 'squareone-inspection/web/.env.local'), 'utf8');
const env = Object.fromEntries(envText.split('\n').filter((l) => l.includes('=')).map((l) => {
  const i = l.indexOf('=');
  return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
}));
const sbR = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

// ---- โหลดข้อมูลใบเสนอราคา + รายการเงิน ----
// ดึงทีละหน้า (ดึงทีเดียวทั้งตารางจะ query timeout เพราะค่า JSON ต่อแถวใหญ่)
const loadKv = async (prefix) => {
  const PAGE = 100;
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sbQ
      .from('kv_store')
      .select('key,value')
      .like('key', `${prefix}%`)
      .order('key', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`อ่าน ${prefix} ไม่ได้: ${error.message}`);
    for (const r of data || []) { try { out.push(JSON.parse(r.value)); } catch { /* ข้ามรายการที่พัง */ } }
    if (!data || data.length < PAGE) break;
  }
  return out;
};

const [quotations, txns] = await Promise.all([loadKv('quotation:'), loadKv('txn:')]);

const inMonth = (dateStr) => String(dateStr || '').slice(0, 7) === YM;
const qById = Object.fromEntries(quotations.map((q) => [q.id, q]));
const typeOf = (q) => (q?.propertyType === 'consult' || q?.propertyType === 'design' ? q.propertyType : q ? 'inspect' : 'other');

// ---- 1) การเงินของเดือนนี้ ----
const monthTx = txns.filter((t) => inMonth(t.date));
const income = monthTx.filter((t) => t.type === 'in').reduce((s, t) => s + (Number(t.amount) || 0), 0);
const expense = monthTx.filter((t) => t.type === 'out').reduce((s, t) => s + (Number(t.amount) || 0), 0);
const incomeByType = { inspect: 0, consult: 0, design: 0, other: 0 };
monthTx.filter((t) => t.type === 'in').forEach((t) => {
  incomeByType[typeOf(t.quotationId ? qById[t.quotationId] : null)] += Number(t.amount) || 0;
});

// ---- 2) ค้างรับรวม (ทุกใบ ไม่จำกัดเดือน) ----
const receivedByQ = {};
txns.filter((t) => t.type === 'in' && t.quotationId).forEach((t) => {
  receivedByQ[t.quotationId] = (receivedByQ[t.quotationId] || 0) + (Number(t.amount) || 0);
});
const outstandingRows = quotations
  .map((q) => ({ q, due: (Number(q.total) || 0) - (receivedByQ[q.id] || 0) }))
  .filter((r) => (Number(r.q.total) || 0) > 0 && r.due > 0)
  .sort((a, b) => b.due - a.due);
const outstandingTotal = outstandingRows.reduce((s, r) => s + r.due, 0);

// ---- 3) ใบเสนอราคาที่ออกในเดือนนี้ ----
const newQuotes = quotations.filter((q) => inMonth(q.date));
const newQuoteValue = newQuotes.reduce((s, q) => s + (Number(q.total) || 0), 0);
const newByType = newQuotes.reduce((acc, q) => { const k = typeOf(q); acc[k] = (acc[k] || 0) + 1; return acc; }, {});

// ---- 4) งานที่ปรึกษารายเดือน ----
const consultRows = quotations.filter((q) => q.propertyType === 'consult').map((q) => {
  const paidThisMonth = txns
    .filter((t) => t.type === 'in' && t.quotationId === q.id && inMonth(t.date))
    .reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const billsThisMonth = Object.values(q.bills || {}).filter((b) => inMonth(b.date)).length;
  const received = receivedByQ[q.id] || 0;
  const months = (q.installments || []).length;
  const paidMonths = (q.installments || []).filter((i) =>
    txns.some((t) => t.type === 'in' && t.quotationId === q.id && (t.installment || '').trim() === (i.name || '').trim())
  ).length;
  return {
    name: `${q.customerName || '-'}${q.project ? ' · ' + q.project : ''}`,
    paidThisMonth, billsThisMonth, months, paidMonths,
    due: Math.max(0, (Number(q.total) || 0) - received),
  };
}).sort((a, b) => b.paidThisMonth - a.paidThisMonth);

// ---- 5) งานตรวจบ้านที่ทำในเดือนนี้ ----
const { data: reports, error: repErr } = await sbR
  .from('reports')
  .select('building_type, round, inspect_date, status')
  .gte('inspect_date', `${YM}-01`)
  .lt('inspect_date', `${d.getFullYear()}-${String(d.getMonth() + 2).padStart(2, '0')}-01`);
if (repErr) console.error('อ่านรายงานตรวจบ้านไม่ได้:', repErr.message);
const reps = reports || [];
const byBuilding = reps.reduce((acc, r) => { const k = r.building_type || 'ไม่ระบุ'; acc[k] = (acc[k] || 0) + 1; return acc; }, {});
const byRound = reps.reduce((acc, r) => { const k = `รอบ ${r.round || 1}`; acc[k] = (acc[k] || 0) + 1; return acc; }, {});
const BUILDING_TH = { house: 'บ้าน', condo: 'คอนโด', second_hand: 'บ้านมือสอง', 'ไม่ระบุ': 'ไม่ระบุ' };

// ---- สร้างเนื้อหา ----
const lines = [];
const L = (s = '') => lines.push(s);

L(`สรุปผลประกอบการเดือน${MONTH_LABEL}`);
L('='.repeat(44));
L('');
L('【 การเงิน 】');
L(`  รายรับ        ${baht(income)} บาท`);
L(`  รายจ่าย       ${baht(expense)} บาท`);
L(`  คงเหลือ       ${baht(income - expense)} บาท`);
L('');
L('  รายรับแยกตามประเภทงาน');
const TYPE_TH = { inspect: 'งานตรวจบ้าน/คอนโด', consult: 'งานที่ปรึกษา', design: 'งานออกแบบ', other: 'อื่นๆ (ไม่ผูกใบ)' };
Object.entries(incomeByType).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
  .forEach(([k, v]) => L(`    • ${TYPE_TH[k]}: ${baht(v)} บาท (${income > 0 ? Math.round((v / income) * 100) : 0}%)`));
if (Object.values(incomeByType).every((v) => v === 0)) L('    • ไม่มีรายรับในเดือนนี้');
L('');
L(`【 ใบเสนอราคาที่ออกในเดือนนี้ 】 ${newQuotes.length} ใบ · มูลค่า ${baht(newQuoteValue)} บาท`);
Object.entries(newByType).forEach(([k, v]) => L(`    • ${TYPE_TH[k]}: ${v} ใบ`));
if (!newQuotes.length) L('    • ไม่มีใบเสนอราคาใหม่');
L('');
L(`【 งานตรวจบ้านที่ทำในเดือนนี้ 】 ${reps.length} ยูนิต`);
Object.entries(byBuilding).forEach(([k, v]) => L(`    • ${BUILDING_TH[k] || k}: ${v} ยูนิต`));
Object.entries(byRound).sort().forEach(([k, v]) => L(`    • ${k}: ${v} ครั้ง`));
if (!reps.length) L('    • ไม่มีงานตรวจในเดือนนี้');
L('');
const consultDue = consultRows.reduce((s, r) => s + r.due, 0);
const consultPaid = consultRows.reduce((s, r) => s + r.paidThisMonth, 0);
const active = consultRows.filter((r) => r.paidThisMonth > 0 || r.billsThisMonth > 0);
const quiet = consultRows.filter((r) => r.paidThisMonth === 0 && r.billsThisMonth === 0 && r.due > 0);
L(`【 งานที่ปรึกษารายเดือน 】 ${consultRows.length} โครงการ · เก็บเงินเดือนนี้ ${baht(consultPaid)} บาท · ค้างรวม ${baht(consultDue)} บาท`);
if (!consultRows.length) L('    • ยังไม่มีโครงการที่ปรึกษา');
if (active.length) L('  มีความเคลื่อนไหวเดือนนี้:');
active.forEach((r) => {
  L(`    • ${r.name}`);
  L(`        เก็บเงิน ${baht(r.paidThisMonth)} บาท · วางบิล ${r.billsThisMonth} ใบ · คืบหน้า ${r.paidMonths}/${r.months} เดือน · ค้าง ${baht(r.due)} บาท`);
});
if (quiet.length) {
  L(`  ⚠️ ไม่มีความเคลื่อนไหวเดือนนี้ (ยังไม่วางบิล/ยังไม่เก็บเงิน) ${quiet.length} โครงการ:`);
  quiet.forEach((r) => L(`    • ${r.name} — คืบหน้า ${r.paidMonths}/${r.months} เดือน · ค้าง ${baht(r.due)} บาท`));
}
L('');
L(`【 ค้างรับจากลูกค้า (ทั้งหมด) 】 ${baht(outstandingTotal)} บาท · ${outstandingRows.length} ใบ`);
outstandingRows.slice(0, 5).forEach((r) => {
  L(`    • ${r.q.customerName || '-'}${r.q.project ? ' · ' + r.q.project : ''}: ค้าง ${baht(r.due)} บาท`);
});
if (outstandingRows.length > 5) L(`    • (และอีก ${outstandingRows.length - 5} ใบ)`);
L('');
L('— สรุปอัตโนมัติจากระบบใบเสนอราคาและระบบรายงานตรวจบ้าน');

const text = lines.join('\n');

if (!asHtml) {
  console.log(text);
} else {
  const esc = (s) => String(s).replace(/[&<>]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m]));
  console.log(`<div style="font-family:-apple-system,'Segoe UI',Tahoma,sans-serif;font-size:14px;line-height:1.7;color:#1c1917">
<h2 style="margin:0 0 4px">สรุปผลประกอบการเดือน${esc(MONTH_LABEL)}</h2>
<pre style="font-family:inherit;font-size:14px;white-space:pre-wrap;margin:0">${esc(text.split('\n').slice(2).join('\n'))}</pre>
</div>`);
}
