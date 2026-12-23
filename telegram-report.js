const { Resvg } = require('@resvg/resvg-js');

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtPbxDuration(seconds) {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec <= 0) return '—';
  if (sec < 60) return '< 1 daq';
  const hours = Math.floor(sec / 3600);
  const mins = Math.round((sec % 3600) / 60);
  if (hours > 0) {
    if (mins >= 60) return `${hours + 1} soat`;
    return mins > 0 ? `${hours} soat ${mins} daq` : `${hours} soat`;
  }
  return `${mins} daq`;
}

function formatDateDisplay(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || '';
  const [y, m, d] = isoDate.split('-');
  return `${d}.${m}.${y}`;
}

function getRatingColors(score) {
  const num = parseFloat(score);
  if (isNaN(num) || num <= 0) return null;
  if (num < 3.5) return { text: '#ef4444', bg: '#fef2f2', border: '#fecaca' };
  if (num < 4.5) return { text: '#f59e0b', bg: '#fffbeb', border: '#fde68a' };
  return { text: '#10b981', bg: '#ecfdf5', border: '#a7f3d0' };
}

/**
 * Generates a crisp PNG buffer of the OnlinePBX operators report table
 * matching the AloqaPro dashboard design.
 */
function renderPbxReportPng({ branch, title, dateIso, statsData }) {
  const summary = statsData?.summary || {};
  const rawOperators = Array.isArray(statsData?.operators) ? statsData.operators : [];

  const isSamarkand = branch === 'samarkand';
  const allowedTashkent = ['100', '101', '102', '103', '104', '105', '5002'];
  const isExcludedSamarkand = (n) => !n || n === '10' || n === '5000' || n === '5100' || n === '5101' || /^5\d{3}$/.test(n) || String(n).length <= 2;

  let operators = rawOperators.filter((op) => {
    const num = String(op.operator_number || '').trim();
    if (isSamarkand) return !isExcludedSamarkand(num);
    if (!allowedTashkent.includes(num)) return false;
    if (num === '5002' && !(op.answered_calls > 0 || op.assigned_calls > 0)) return false;
    return true;
  });

  const totalX = Number(summary.total_calls || 0);
  const accountsCount = isSamarkand ? 2 : Number(summary.accounts_count || 6);
  const targetQuotaPerAccount = isSamarkand
    ? Math.round((totalX / 2) * 10) / 10
    : (summary.target_quota != null ? Number(summary.target_quota) : Math.round((totalX / accountsCount) * 10) / 10);

  const width = 1280;
  const padX = 28;
  const padTop = 24;
  const headerCardH = 74;
  const tableHeaderH = 44;
  const rowH = 58;
  const emptyRowH = 70;
  const bodyRowsH = operators.length > 0 ? operators.length * rowH : emptyRowH;
  const height = padTop + headerCardH + 14 + tableHeaderH + bodyRowsH + 24;

  // Column X positions
  const cols = {
    idx: padX + 20,
    op: padX + 76,
    name: padX + 200,
    incoming: padX + 465,
    answered: padX + 600,
    percent: padX + 725,
    totalTalk: padX + 915,
    avgTalk: padX + 1035,
    rating: padX + 1135
  };

  const fontFamily = 'DejaVu Sans, Liberation Sans, Segoe UI, Arial, sans-serif';
  const monoFamily = 'DejaVu Sans Mono, Liberation Mono, Consolas, monospace';

  const dateDisp = formatDateDisplay(dateIso);
  const answeredTotal = Number(summary.answered_calls || 0);
  const missedTotal = Number(summary.missed_calls || 0);
  const answeredPct = Number(summary.answered_percent || 0);

  let rowsSvg = '';
  if (operators.length === 0) {
    rowsSvg = `
      <text x="${width / 2}" y="${padTop + headerCardH + 14 + tableHeaderH + 42}" text-anchor="middle" font-family="${fontFamily}" font-size="14" fill="#94a3b8">
        Bugun uchun qo'ng'iroqlar ma'lumoti topilmadi
      </text>
    `;
  } else {
    operators.forEach((op, idx) => {
      const y = padTop + headerCardH + 14 + tableHeaderH + idx * rowH;
      const midY = y + rowH / 2;
      const opNum = String(op.operator_number || '—').trim();
      const is5002 = opNum === '5002';
      const answeredCalls = Number(op.answered_calls || 0);
      const quota = is5002 ? null : (isSamarkand ? targetQuotaPerAccount : (op.target_quota != null ? Number(op.target_quota) : targetQuotaPerAccount));
      const pctVal = (is5002 || !quota)
        ? 0
        : (isSamarkand
          ? Math.round((answeredCalls / quota) * 100 * 10) / 10
          : (typeof op.answered_percent === 'number' ? op.answered_percent : Math.round((answeredCalls / quota) * 100 * 10) / 10));

      const pctColor = pctVal >= 80 ? '#10b981' : (pctVal >= 50 ? '#f59e0b' : '#ef4444');
      const barMaxW = 120;
      const barFillW = Math.round((Math.min(100, Math.max(0, pctVal)) / 100) * barMaxW);

      const totalTalkStr = fmtPbxDuration(op.total_talk_seconds || 0);
      const avgTalkStr = fmtPbxDuration(op.avg_talk_seconds || 0);
      const incomingDisp = (op.total_calls && op.total_calls > 0) ? op.total_calls : totalX;

      const rowBorder = idx < operators.length - 1
        ? `<line x1="${padX}" y1="${y + rowH}" x2="${width - padX}" y2="${y + rowH}" stroke="#eef2f7" stroke-width="1"/>`
        : '';

      const rc = getRatingColors(op.avg_rating);
      const ratingSvg = rc
        ? `<g>
            <rect x="${cols.rating - 10}" y="${midY - 12}" width="66" height="24" rx="12" fill="${rc.bg}" stroke="${rc.border}" stroke-width="1"/>
            <path d="M${cols.rating + 5} ${midY - 5} l1.5 3.1 3.4.5-2.5 2.4.6 3.4-3-1.6-3 1.6.6-3.4-2.5-2.4 3.4-.5z" fill="${rc.text}"/>
            <text x="${cols.rating + 15}" y="${midY + 4}" font-family="${fontFamily}" font-size="11.5" font-weight="700" fill="${rc.text}">${escapeXml(op.avg_rating)} (${Number(op.rated_calls_count || 0)})</text>
          </g>`
        : `<text x="${cols.rating + 6}" y="${midY + 4}" font-family="${fontFamily}" font-size="13" fill="#94a3b8">—</text>`;

      const percentSvg = (is5002 || quota == null)
        ? `<text x="${cols.percent}" y="${midY + 4}" font-family="${fontFamily}" font-size="13" fill="#94a3b8">—</text>`
        : `<g>
            <rect x="${cols.percent}" y="${midY - 4}" width="${barMaxW}" height="8" rx="4" fill="#e2e8f0"/>
            ${barFillW > 0 ? `<rect x="${cols.percent}" y="${midY - 4}" width="${barFillW}" height="8" rx="4" fill="${pctColor}"/>` : ''}
            <text x="${cols.percent + barMaxW + 12}" y="${midY + 4}" font-family="${fontFamily}" font-size="12.5" font-weight="700" fill="${pctColor}">${pctVal}%</text>
          </g>`;

      const normaSvg = is5002
        ? ''
        : `<text x="${cols.incoming}" y="${midY + 14}" font-family="${fontFamily}" font-size="10.5" fill="#94a3b8">norma: ${quota}</text>`;

      rowsSvg += `
        <g>
          ${rowBorder}
          <text x="${cols.idx}" y="${midY + 4}" font-family="${fontFamily}" font-size="12.5" fill="#64748b">${idx + 1}</text>
          <g>
            <rect x="${cols.op}" y="${midY - 12}" width="72" height="24" rx="12" fill="#ecfdf5" stroke="#a7f3d0" stroke-width="1"/>
            <path d="M${cols.op + 12} ${midY - 4} c0-.6.4-1 1-1h2c.5 0 .9.3 1 .8l.4 1.8c.1.4 0 .8-.3 1l-.9.8c.7 1.4 1.8 2.5 3.2 3.2l.8-.9c.3-.3.7-.4 1-.3l1.8.4c.5.1.8.5.8 1v2c0 .6-.4 1-1 1-4.9 0-9-4.1-9-9z" fill="none" stroke="#059669" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
            <text x="${cols.op + 30}" y="${midY + 4}" font-family="${monoFamily}" font-size="12" font-weight="700" fill="#059669">${escapeXml(opNum)}</text>
          </g>
          <text x="${cols.name}" y="${midY + 4}" font-family="${fontFamily}" font-size="13" font-weight="700" fill="#1e293b">${escapeXml(op.employee_name || ('Operator ' + opNum))}</text>
          <text x="${cols.incoming}" y="${is5002 ? midY + 4 : midY - 1}" font-family="${fontFamily}" font-size="13" font-weight="700" fill="#1e293b">${incomingDisp}</text>
          ${normaSvg}
          <g>
            <rect x="${cols.answered}" y="${midY - 12}" width="40" height="24" rx="12" fill="#ecfdf5" stroke="#a7f3d0" stroke-width="1"/>
            <text x="${cols.answered + 20}" y="${midY + 4}" text-anchor="middle" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#059669">${answeredCalls}</text>
          </g>
          ${percentSvg}
          <text x="${cols.totalTalk}" y="${midY + 4}" font-family="${fontFamily}" font-size="12.5" font-weight="600" fill="#334155">${escapeXml(totalTalkStr)}</text>
          <text x="${cols.avgTalk}" y="${midY + 4}" font-family="${fontFamily}" font-size="12.5" fill="#475569">${escapeXml(avgTalkStr)}</text>
          ${ratingSvg}
        </g>
      `;
    });
  }

  const thY = padTop + headerCardH + 14;
  const thMidY = thY + 27;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#f8fafc"/>

  <!-- Top Summary Header -->
  <rect x="${padX}" y="${padTop}" width="${width - padX * 2}" height="${headerCardH}" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.2"/>
  <text x="${padX + 20}" y="${padTop + 30}" font-family="${fontFamily}" font-size="17" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>
  <text x="${padX + 20}" y="${padTop + 53}" font-family="${fontFamily}" font-size="12.5" fill="#64748b">
    Sana: ${escapeXml(dateDisp)}  •  Kiruvchi (X): ${totalX}  •  Gaplashilgan: ${answeredTotal} (${answeredPct}%)  •  Propushnniy: ${missedTotal}  •  Akkauntlar: ${accountsCount} ta  •  Norma (Z): ${targetQuotaPerAccount}
  </text>

  <!-- Main Table Card -->
  <rect x="${padX}" y="${thY}" width="${width - padX * 2}" height="${tableHeaderH + bodyRowsH}" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.2"/>
  <rect x="${padX}" y="${thY}" width="${width - padX * 2}" height="${tableHeaderH}" rx="12" fill="#f1f5f9"/>
  <rect x="${padX}" y="${thY + tableHeaderH - 10}" width="${width - padX * 2}" height="10" fill="#f1f5f9"/>
  <line x1="${padX}" y1="${thY + tableHeaderH}" x2="${width - padX}" y2="${thY + tableHeaderH}" stroke="#e2e8f0" stroke-width="1"/>

  <text x="${cols.idx}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">#</text>
  <text x="${cols.op}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">Operator</text>
  <text x="${cols.name}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">Mas'ul xodim</text>
  <text x="${cols.incoming}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">Kiruvchi</text>
  <text x="${cols.answered}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">Gaplashilgan</text>
  <text x="${cols.percent}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">Qabul foizi (Y/Z)</text>
  <text x="${cols.totalTalk}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">Jami suhbat</text>
  <text x="${cols.avgTalk}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">O'rtacha vaqt</text>
  <text x="${cols.rating}" y="${thMidY}" font-family="${fontFamily}" font-size="12" font-weight="700" fill="#475569">Qo'yilgan baho</text>

  ${rowsSvg}
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width * 2 },
    font: { loadSystemFonts: true }
  });
  const rendered = resvg.render();
  return rendered.asPng();
}

async function sendTelegramPhoto(botToken, chatId, pngBuffer, filename, caption) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  const blob = new Blob([pngBuffer], { type: 'image/png' });
  form.append('photo', blob, filename);

  const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
    method: 'POST',
    body: form
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.description || `Telegram API xatosi (HTTP ${resp.status})`);
  }
  return data.result;
}

function buildTelegramCaption(title, dateIso, statsData) {
  const s = statsData?.summary || {};
  const dateDisp = formatDateDisplay(dateIso);
  const totalTalk = fmtPbxDuration(s.total_talk_seconds || 0);
  const avgTalk = fmtPbxDuration(s.avg_talk_seconds || 0);
  return [
    `<b>${escapeXml(title)}</b>`,
    `Sana: <b>${escapeXml(dateDisp)}</b>`,
    `Kiruvchi: <b>${s.total_calls || 0}</b> | Gaplashilgan: <b>${s.answered_calls || 0} (${s.answered_percent || 0}%)</b> | Propushnniy: <b>${s.missed_calls || 0}</b>`,
    `Suhbat vaqti: <b>${totalTalk}</b> (o'rtacha: <b>${avgTalk}</b>)`
  ].join('\n');
}

module.exports = {
  renderPbxReportPng,
  sendTelegramPhoto,
  buildTelegramCaption,
  fmtPbxDuration
};
