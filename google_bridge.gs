/**
 * A.R.C.H.I. Google bridge: a private, READ-ONLY link between ARCHI on
 * your Mac and your own Gmail / Google Sheets / Google Docs.
 *
 * It runs inside YOUR Google account. It only answers requests that carry
 * the secret key below, it never changes, sends or deletes anything, and it
 * doesn't store what it reads.
 *
 * Setup: Settings → Connections → Google in ARCHI walks you through it.
 */
const TOKEN = 'PASTE_TOKEN_HERE';

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (!TOKEN || TOKEN === 'PASTE_TOKEN' + '_HERE' || p.token !== TOKEN) return out_({ error: 'unauthorized' });
  try {
    switch (p.action) {
      case 'ping':  return out_({ ok: true, email: Session.getEffectiveUser().getEmail() });
      case 'gmail': return out_(gmail_(p.q, p.max));
      case 'sheet': return out_(sheet_(p.id, p.tab));
      case 'doc':   return out_(doc_(p.id));
      default:      return out_({ error: 'unknown action' });
    }
  } catch (err) {
    return out_({ error: String(err && err.message || err) });
  }
}

function gmail_(q, max) {
  const query = q || 'is:unread in:inbox newer_than:3d';
  const n = Math.min(Math.max(Number(max) || 8, 1), 20);
  const threads = GmailApp.search(query, 0, n);
  return {
    messages: threads.map(function (t) {
      const msgs = t.getMessages();
      const m = msgs[msgs.length - 1];
      return {
        from: m.getFrom(),
        subject: m.getSubject(),
        date: m.getDate().toISOString(),
        unread: t.isUnread(),
        important: t.isImportant(),
        snippet: m.getPlainBody().replace(/\s+/g, ' ').slice(0, 500)
      };
    })
  };
}

function sheet_(id, tab) {
  const ss = SpreadsheetApp.openById(id);
  const sheets = tab ? [ss.getSheetByName(tab)] : ss.getSheets().slice(0, 6);
  return {
    title: ss.getName(),
    sheets: sheets.filter(Boolean).map(function (sh) {
      const all = sh.getDataRange().getDisplayValues();
      // keep the header + the most recent rows, so new deadlines are never cut off
      const rows = all.length <= 2000 ? all : [all[0]].concat(all.slice(-1999));
      return { name: sh.getName(), rows: rows };
    })
  };
}

function doc_(id) {
  const d = DocumentApp.openById(id);
  return { title: d.getName(), text: d.getBody().getText().slice(0, 40000) };
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Run this once from the editor to grant permissions (Run ▸ authorize). */
function authorize() {
  GmailApp.getInboxUnreadCount();
  SpreadsheetApp.getActiveSpreadsheet && DocumentApp.getActiveDocument;
}
