(() => {
  'use strict';

  const STORAGE_KEYS = {
    PIN: 'bible_qt_saved_pin_v1',
    CHECKS: 'bible_qt_checks_v1',
    THEME: 'bible_qt_theme_v1',
    FONT: 'bible_qt_font_v1',
    PINYIN: 'bible_qt_pinyin_v1',
    MEANING: 'bible_qt_meaning_v1'
  };

  const FONT_STEPS = ['sm', 'md', 'lg', 'xl'];
  const FONT_LABELS = { sm: '가-', md: '가', lg: '가+', xl: '특대' };

  let appData = null; // Decrypted payload: { generatedAt, notes: [...] }
  let encryptedBundle = null;
  let currentNoteId = null;
  let currentTab = 'qt';
  let showPinyin = localStorage.getItem(STORAGE_KEYS.PINYIN) !== '0';
  let showMeaning = localStorage.getItem(STORAGE_KEYS.MEANING) !== '0';

  // Car Hands-Free Audio State
  let carState = {
    open: false,
    playing: false,
    mode: 'today', // 'today' | 'chinese'
    rate: 0.85,
    tracks: [],
    index: 0,
    stepTimer: null,
    wakeLock: null,
    sessionToken: 0
  };

  const $ = (id) => document.getElementById(id);

  // ---------- Theme & Font Initialization ----------
  function initAppearance() {
    const savedTheme = localStorage.getItem(STORAGE_KEYS.THEME);
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = savedTheme || (prefersDark ? 'dark' : 'light');
    applyTheme(theme);

    const savedFont = localStorage.getItem(STORAGE_KEYS.FONT) || 'md';
    applyFont(FONT_STEPS.includes(savedFont) ? savedFont : 'md');
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    $('theme-icon').textContent = theme === 'dark' ? '☀️' : '🌙';
    $('meta-theme-color').setAttribute('content', theme === 'dark' ? '#111315' : '#FAF8F5');
  }

  function applyFont(step) {
    document.body.setAttribute('data-font', step);
    $('font-badge').textContent = FONT_LABELS[step] || '가';
  }

  // ---------- AES-256-GCM Web Crypto Decryption ----------
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  async function decryptPayload(bundle, pin) {
    const enc = new TextEncoder();
    const salt = b64ToBytes(bundle.salt);
    const iv = b64ToBytes(bundle.iv);
    const ciphertext = b64ToBytes(bundle.ct);

    const baseKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(String(pin).trim()),
      'PBKDF2',
      false,
      ['deriveKey']
    );

    const aesKey = await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt,
        iterations: bundle.iter || 200000,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );

    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      ciphertext
    );

    const jsonText = new TextDecoder().decode(plainBuf);
    return JSON.parse(jsonText);
  }

  // ---------- Checkboxes State ----------
  function getChecks() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.CHECKS) || '{}');
    } catch {
      return {};
    }
  }

  function isChecked(checkId) {
    return Boolean(getChecks()[checkId]);
  }

  function toggleCheck(checkId) {
    const checks = getChecks();
    checks[checkId] = !checks[checkId];
    localStorage.setItem(STORAGE_KEYS.CHECKS, JSON.stringify(checks));
    return checks[checkId];
  }

  // ---------- Speech Synthesis (Chinese & Korean) ----------
  function hasChinese(str) {
    return /[\u4e00-\u9fff]/.test(str || '');
  }

  function pickVoice(langPrefix) {
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    const exact = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(langPrefix.toLowerCase()));
    // Prefer enhanced / natural Apple voices (e.g., Tingting, Meijia, Yuna, Sora)
    return (
      exact.find((v) => /premium|enhanced|ting|mei|yuna|sora|natural/i.test(v.name)) ||
      exact.find((v) => v.localService) ||
      exact[0] ||
      null
    );
  }

  function stopSpeech() {
    carState.sessionToken++;
    if (carState.stepTimer) {
      clearTimeout(carState.stepTimer);
      carState.stepTimer = null;
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }

  function speakOnce(text, lang = 'zh-CN', rate = 0.92) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window) || !text) {
        resolve();
        return;
      }
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang;
      utter.rate = rate;
      const v = pickVoice(lang === 'zh-CN' ? 'zh-CN' : 'ko');
      if (v) utter.voice = v;
      utter.onend = () => resolve();
      utter.onerror = () => resolve();
      window.speechSynthesis.speak(utter);
    });
  }

  async function speakPhrase(text, rate = 0.92, repeat = 1) {
    stopCarPlaybackOnly();
    stopSpeech();
    const token = carState.sessionToken;
    for (let i = 0; i < repeat; i++) {
      if (token !== carState.sessionToken) return;
      await speakOnce(text, 'zh-CN', rate);
      if (i + 1 < repeat) {
        await new Promise((r) => setTimeout(r, 550));
      }
    }
  }

  // ---------- Utility HTML Escaping & Inline Markdown ----------
  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function cleanChineseForTTS(raw) {
    return String(raw || '')
      .replace(/[`*_]/g, '')
      .replace(/\(.*?\)/g, '')
      .replace(/\[.*?\]/g, '')
      .trim();
  }

  function renderInline(md) {
    if (!md) return '';
    let s = esc(md);

    // Replace Obsidian wikilinks [[path|label]] or [[label]]
    s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2');
    s = s.replace(/\[\[([^\]]+)\]\]/g, '$1');

    // Inline code: if it contains Chinese characters, attach an inline speaker button!
    s = s.replace(/`([^`]+)`/g, (_, codeText) => {
      if (hasChinese(codeText) && !/CCB$/i.test(codeText.trim())) {
        const cleanZh = esc(cleanChineseForTTS(codeText));
        return `<code>${codeText}</code><button type="button" class="inline-speak-btn" data-speak-zh="${cleanZh}" title="중국어 발음 듣기">🔊</button>`;
      }
      return `<code>${codeText}</code>`;
    });

    // Bold & Italic
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    return s;
  }

  function renderMarkdownBlocks(markdown) {
    const lines = String(markdown || '').split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i++;
        continue;
      }

      // Headings
      const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        const level = Math.min(Math.max(hMatch[1].length, 2), 4);
        out.push(`<h${level}>${renderInline(hMatch[2].trim())}</h${level}>`);
        i++;
        continue;
      }

      // Horizontal Rule
      if (/^---+$/.test(line.trim())) {
        i++;
        continue;
      }

      // Blockquote
      if (line.trim().startsWith('>')) {
        const qLines = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        out.push(`<blockquote>${qLines.map((l) => `<p>${renderInline(l)}</p>`).join('')}</blockquote>`);
        continue;
      }

      // Markdown Table
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1])) {
        const tableLines = [];
        while (i < lines.length && lines[i].includes('|')) {
          tableLines.push(lines[i]);
          i++;
        }
        out.push(renderGenericTable(tableLines));
        continue;
      }

      // Unordered or Ordered List
      if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
        const isOrdered = /^\s*\d+\.\s+/.test(line);
        const tag = isOrdered ? 'ol' : 'ul';
        const items = [];
        while (i < lines.length && (/^\s*([-*]|\d+\.)\s+/.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
          const cur = lines[i];
          if (/^\s*([-*]|\d+\.)\s+/.test(cur)) {
            const cleaned = cur.replace(/^\s*([-*]|\d+\.)\s+/, '').replace(/^\[[ xX]\]\s*/, '');
            items.push([cleaned]);
          } else if (items.length > 0) {
            items[items.length - 1].push(cur.trim());
          }
          i++;
        }
        out.push(
          `<${tag}>${items
            .map((parts) => `<li>${parts.map((p) => renderInline(p)).join('<br/>')}</li>`)
            .join('')}</${tag}>`
        );
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !lines[i].trim().startsWith('>') &&
        !/^\s*([-*]|\d+\.)\s+/.test(lines[i]) &&
        !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1]))
      ) {
        pLines.push(lines[i].trim());
        i++;
      }
      out.push(`<p>${pLines.map((l) => renderInline(l)).join('<br/>')}</p>`);
    }

    return out.join('\n');
  }

  function parseTableCells(row) {
    let r = row.trim();
    if (r.startsWith('|')) r = r.slice(1);
    if (r.endsWith('|')) r = r.slice(0, -1);
    return r.split('|').map((c) => c.trim());
  }

  function renderGenericTable(tableLines) {
    if (tableLines.length < 2) return '';
    const headers = parseTableCells(tableLines[0]);
    const rows = tableLines.slice(2).map(parseTableCells);
    return `<div class="table-scroll"><table><thead><tr>${headers
      .map((h) => `<th>${renderInline(h)}</th>`)
      .join('')}</tr></thead><tbody>${rows
      .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>`;
  }

  // ---------- Find Today's Active QT Item ----------
  function findTodayQT() {
    if (!appData || !appData.notes || !appData.notes.length) return null;

    const now = new Date();
    const mmdd = `${now.getMonth() + 1}/${now.getDate()}`;
    const mmddPadded = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`;

    // 1. Exact date match in Day label (e.g., "12/28" or "1/1")
    for (const note of appData.notes) {
      for (const item of note.qtDays || []) {
        if (item.dateHint === mmdd || item.dateHint === mmddPadded) {
          return { note, item };
        }
      }
    }

    // 2. Otherwise pick the first uncompleted Day in the latest note
    const latest = appData.notes[0];
    if (latest && latest.qtDays && latest.qtDays.length) {
      const nextUnchecked = latest.qtDays.find((d) => !isChecked(d.id));
      return { note: latest, item: nextUnchecked || latest.qtDays[0] };
    }
    return null;
  }

  // ---------- Render Home View ----------
  function renderHome(filterText = '') {
    if (!appData) return;
    const q = filterText.trim().toLowerCase();

    // Hero Today QT Card (hide while searching)
    const heroEl = $('today-hero');
    const todayPick = !q ? findTodayQT() : null;
    if (todayPick) {
      const { note, item } = todayPick;
      const done = isChecked(item.id);
      const cleanZh = esc(cleanChineseForTTS(item.zh));
      heroEl.innerHTML = `
        <div class="hero-card">
          <div class="hero-eyebrow">
            <span>🌅 오늘의 아침 QT · ${esc(note.scripture || note.date)}</span>
            <span>${esc(note.sermonTitle || '')}</span>
          </div>
          <h2 class="hero-day-title">${esc(item.heading)}</h2>
          ${
            item.zh
              ? `<div class="zh-speech-box">
                  <div class="zh-large">${esc(item.zh)}</div>
                  ${item.pinyin ? `<div class="pinyin-line">${esc(item.pinyin)}</div>` : ''}
                  <div class="tts-bar">
                    <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.92">🔊 발음 듣기</button>
                    <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.72">🐢 느리게</button>
                    <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.85" data-repeat="3">🔁 3회 낭독</button>
                  </div>
                </div>`
              : ''
          }
          ${item.meditation ? `<div class="qt-meta-row"><strong>묵상</strong>${renderInline(item.meditation)}</div>` : ''}
          ${item.prayer ? `<div class="qt-meta-row"><strong>기도</strong>${renderInline(item.prayer)}</div>` : ''}
          <div class="hero-actions">
            <button type="button" class="check-pill ${done ? 'done' : ''}" data-toggle-check="${esc(item.id)}">
              ${done ? '✓ 오늘 QT 완료됨' : '○ 오늘 QT 완료 체크'}
            </button>
            <button type="button" class="hero-open-link" data-open-note="${esc(note.id)}">전체 말씀 보기 →</button>
          </div>
        </div>
      `;
      heroEl.classList.remove('hidden');
    } else {
      heroEl.innerHTML = '';
      heroEl.classList.add('hidden');
    }

    // Filtered Note List
    const filtered = appData.notes.filter((n) => {
      if (!q) return true;
      return (n.searchText || '').toLowerCase().includes(q);
    });

    $('notes-count').textContent = `총 ${filtered.length}편`;
    const listEl = $('notes-list');

    if (!filtered.length) {
      listEl.innerHTML = `<div class="prose-card" style="text-align:center;color:var(--text-muted)">검색 결과가 없습니다.</div>`;
    } else {
      listEl.innerHTML = filtered
        .map((n) => {
          const totalDays = (n.qtDays || []).length;
          const doneDays = (n.qtDays || []).filter((d) => isChecked(d.id)).length;
          return `
            <article class="note-card" data-open-note="${esc(n.id)}">
              <div class="note-card-top">
                <div class="badge-group">
                  ${n.category ? `<span class="cat-badge">${esc(n.category)}</span>` : ''}
                  <span class="date-label">${esc(n.date)}</span>
                </div>
                ${
                  totalDays > 0
                    ? `<span class="qt-progress-pill">QT ${doneDays}/${totalDays}</span>`
                    : ''
                }
              </div>
              <h3 class="note-card-title">${esc(n.sermonTitle || n.title)}</h3>
              <p class="note-card-scripture">📖 ${esc(n.scripture || '')}</p>
              ${
                n.confession
                  ? `<div class="note-card-confession">${renderInline(n.confession)}</div>`
                  : ''
              }
            </article>
          `;
        })
        .join('');
    }

    if (appData.generatedAt) {
      const d = new Date(appData.generatedAt);
      $('sync-timestamp').textContent = `최근 옵시디언 동기화: ${d.toLocaleDateString('ko-KR')} ${d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`;
    }
  }

  // ---------- Render Detail View ----------
  function openNote(noteId, tab = 'qt') {
    const note = (appData?.notes || []).find((n) => n.id === noteId);
    if (!note) return;

    currentNoteId = noteId;
    currentTab = tab;

    // If note has no parsed qtDays, default to 'all'
    if (currentTab === 'qt' && (!note.qtDays || !note.qtDays.length)) {
      currentTab = 'all';
    }

    $('home-view').classList.add('hidden');
    $('detail-view').classList.remove('hidden');
    $('btn-back').classList.remove('hidden');
    $('brand-title').classList.add('hidden');
    $('detail-tabs').classList.remove('hidden');

    // Header Card
    $('detail-header-card').innerHTML = `
      <div class="badge-group">
        ${note.category ? `<span class="cat-badge">${esc(note.category)}</span>` : ''}
        <span class="date-label">${esc(note.date)}</span>
      </div>
      <h1 class="detail-title">${esc(note.sermonTitle || note.title)}</h1>
      <div class="detail-callout">
        ${note.headerLines.map((l) => `<p>${renderInline(l)}</p>`).join('')}
      </div>
    `;

    updateDetailTabUI();
    renderDetailTabContent(note);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function closeNote() {
    currentNoteId = null;
    $('detail-view').classList.add('hidden');
    $('home-view').classList.remove('hidden');
    $('btn-back').classList.add('hidden');
    $('brand-title').classList.remove('hidden');
    $('detail-tabs').classList.add('hidden');
    renderHome($('search-input').value);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function updateDetailTabUI() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === currentTab);
    });
    const zhCtrl = $('chinese-controls');
    if (currentTab === 'chinese' || currentTab === 'qt' || currentTab === 'all') {
      zhCtrl.classList.toggle('hidden', currentTab === 'sermon');
    } else {
      zhCtrl.classList.add('hidden');
    }
    $('toggle-pinyin').classList.toggle('active', showPinyin);
    $('toggle-pinyin').textContent = showPinyin ? '병음 표시 ON' : '병음 숨김 (암송)';
    $('toggle-meaning').classList.toggle('active', showMeaning);
    $('toggle-meaning').textContent = showMeaning ? '한국어 뜻 ON' : '뜻 가리기 (터치시 확인)';

    document.body.classList.toggle('hide-pinyin', !showPinyin);
    document.body.classList.toggle('hide-meaning', !showMeaning);
  }

  function renderQTListHTML(note) {
    if (!note.qtDays || !note.qtDays.length) {
      return `<div class="prose-card">${renderMarkdownBlocks(note.sections.qt || '아침 QT 항목이 없습니다.')}</div>`;
    }
    return `
      <div class="qt-day-list">
        ${note.qtDays
          .map((item) => {
            const done = isChecked(item.id);
            const cleanZh = esc(cleanChineseForTTS(item.zh));
            return `
              <div class="qt-day-card ${done ? 'completed' : ''}" data-day-card="${esc(item.id)}">
                <div class="qt-day-head" data-toggle-check="${esc(item.id)}">
                  <span class="qt-checkbox">${done ? '✓' : ''}</span>
                  <div class="qt-day-heading">${esc(item.heading)}</div>
                </div>
                ${
                  item.zh
                    ? `<div class="zh-speech-box">
                        <div class="zh-large">${esc(item.zh)}</div>
                        ${item.pinyin ? `<div class="pinyin-line">${esc(item.pinyin)}</div>` : ''}
                        <div class="tts-bar">
                          <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.92">🔊 발음</button>
                          <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.72">🐢 느리게</button>
                          <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.85" data-repeat="3">🔁 3회 연속</button>
                        </div>
                      </div>`
                    : ''
                }
                ${item.meditation ? `<div class="qt-meta-row"><strong>묵상</strong>${renderInline(item.meditation)}</div>` : ''}
                ${item.prayer ? `<div class="qt-meta-row"><strong>기도</strong>${renderInline(item.prayer)}</div>` : ''}
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  function renderChineseSectionHTML(note) {
    const zhData = note.chineseParsed || {};
    const blocks = [];

    // 1. Bible Verses Cards
    if (zhData.verses && zhData.verses.length) {
      blocks.push(`
        <div class="zh-section-block">
          <h2 class="zh-block-title">📜 중국어 성경 본문</h2>
          <div class="verse-card-list">
            ${zhData.verses
              .map((v) => {
                const cleanZh = esc(cleanChineseForTTS(v.zh));
                return `
                  <div class="verse-card">
                    <div class="verse-card-top">
                      <span class="verse-num">${esc(/^\d+$/.test(String(v.verse)) ? `${v.verse}절` : v.verse)}</span>
                      <div>
                        <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.9">🔊 듣기</button>
                        <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.7">🐢 느리게</button>
                      </div>
                    </div>
                    <div class="zh-large">${esc(v.zh)}</div>
                    ${v.pinyin ? `<div class="pinyin-line">${esc(v.pinyin)}</div>` : ''}
                    ${v.ko ? `<div class="meaning-line" style="font-size:0.9rem;color:var(--text-secondary)">${renderInline(v.ko)}</div>` : ''}
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `);
    }

    // 2. Key Sentences for Memorization
    if (zhData.sentences && zhData.sentences.length) {
      blocks.push(`
        <div class="zh-section-block">
          <h2 class="zh-block-title">🗣️ 핵심 암송 문장</h2>
          <div class="verse-card-list">
            ${zhData.sentences
              .map((s, idx) => {
                const cleanZh = esc(cleanChineseForTTS(s.zh));
                return `
                  <div class="verse-card">
                    <div class="verse-card-top">
                      <span class="verse-num">핵심 ${idx + 1}</span>
                      <div>
                        <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.9">🔊 발음</button>
                        <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.82" data-repeat="3">🔁 3회 반복</button>
                      </div>
                    </div>
                    <div class="zh-large">${esc(s.zh)}</div>
                    ${s.pinyin ? `<div class="pinyin-line">${esc(s.pinyin)}</div>` : ''}
                    ${s.ko ? `<div class="meaning-line" style="font-size:0.92rem;color:var(--text-secondary);font-weight:600">${esc(s.ko)}</div>` : ''}
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `);
    }

    // 3. Vocabulary Flashcards
    if (zhData.vocab && zhData.vocab.length) {
      blocks.push(`
        <div class="zh-section-block">
          <h2 class="zh-block-title">🗂️ 필수 어휘</h2>
          <div class="vocab-grid">
            ${zhData.vocab
              .map((w) => {
                const firstZh = cleanChineseForTTS(w.zh.split('/')[0]);
                return `
                  <div class="vocab-card">
                    <div>
                      <div class="vocab-word">${esc(w.zh)}</div>
                      ${w.pinyin ? `<div class="vocab-pinyin pinyin-line" style="margin:2px 0">${esc(w.pinyin)}</div>` : ''}
                      <div class="vocab-meaning meaning-line">${esc(w.ko)}</div>
                    </div>
                    <button type="button" class="tts-btn" data-speak-zh="${esc(firstZh)}" data-rate="0.86">🔊</button>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `);
    }

    // Fallback or notes inside Chinese section
    if (!blocks.length && note.sections.chinese) {
      return `<div class="prose-card">${renderMarkdownBlocks(note.sections.chinese)}</div>`;
    }
    if (zhData.notes && zhData.notes.length) {
      blocks.push(`<div class="prose-card">${zhData.notes.map((n) => `<blockquote><p>${renderInline(n)}</p></blockquote>`).join('')}</div>`);
    }
    return blocks.join('\n');
  }

  function renderDetailTabContent(note) {
    const body = $('detail-body');
    if (currentTab === 'qt') {
      body.innerHTML = renderQTListHTML(note);
    } else if (currentTab === 'chinese') {
      body.innerHTML = renderChineseSectionHTML(note);
    } else if (currentTab === 'sermon') {
      body.innerHTML = `<div class="prose-card">${renderMarkdownBlocks(note.sections.sermon || note.cleanBody)}</div>`;
    } else {
      // 'all' tab: Sermon + Chinese Cards + QT Checklist
      body.innerHTML = `
        <div class="prose-card" style="margin-bottom:18px">
          <h2>📖 1. 성경 공부 & 설교 핵심 정리</h2>
          ${renderMarkdownBlocks(note.sections.sermon || '')}
        </div>
        ${renderChineseSectionHTML(note)}
        <h2 class="zh-block-title">🌅 3. 매일 아침 QT 체크리스트</h2>
        ${renderQTListHTML(note)}
      `;
    }
  }

  // ---------- Car Hands-Free Continuous Audio Mode ----------
  function buildCarTracks(mode) {
    const targetNote = currentNoteId
      ? appData.notes.find((n) => n.id === currentNoteId)
      : appData.notes[0];
    if (!targetNote) return [];

    const tracks = [];
    if (mode === 'today') {
      const todayPick = currentNoteId
        ? { note: targetNote, item: (targetNote.qtDays || []).find((d) => !isChecked(d.id)) || (targetNote.qtDays || [])[0] }
        : findTodayQT();

      if (todayPick && todayPick.item) {
        const it = todayPick.item;
        tracks.push({
          title: it.heading,
          subtitle: `${todayPick.note.sermonTitle} (${todayPick.note.scripture})`,
          steps: [
            { lang: 'ko-KR', text: `오늘의 아침 큐티. ${it.heading}` },
            ...(it.zh
              ? [
                  { lang: 'ko-KR', text: '중국어 문장을 세 번 함께 낭독합니다.' },
                  { lang: 'zh-CN', text: cleanChineseForTTS(it.zh), pause: 900 },
                  { lang: 'zh-CN', text: cleanChineseForTTS(it.zh), pause: 900 },
                  { lang: 'zh-CN', text: cleanChineseForTTS(it.zh), pause: 800 }
                ]
              : []),
            ...(it.meditation ? [{ lang: 'ko-KR', text: `오늘의 묵상 질문. ${it.meditation}`, pause: 1000 }] : []),
            ...(it.prayer ? [{ lang: 'ko-KR', text: `함께 드리는 아침 기도. ${it.prayer}` }] : [])
          ]
        });
      }
      // Also append remaining days of the note so user can press Next in the car
      for (const d of targetNote.qtDays || []) {
        if (todayPick && todayPick.item && d.id === todayPick.item.id) continue;
        tracks.push({
          title: d.heading,
          subtitle: targetNote.sermonTitle,
          steps: [
            { lang: 'ko-KR', text: d.heading },
            ...(d.zh
              ? [
                  { lang: 'zh-CN', text: cleanChineseForTTS(d.zh), pause: 800 },
                  { lang: 'zh-CN', text: cleanChineseForTTS(d.zh), pause: 800 }
                ]
              : []),
            ...(d.meditation ? [{ lang: 'ko-KR', text: `묵상. ${d.meditation}`, pause: 800 }] : []),
            ...(d.prayer ? [{ lang: 'ko-KR', text: `기도. ${d.prayer}` }] : [])
          ]
        });
      }
    } else {
      // 'chinese' mode: All key memorization sentences + QT sentences + Bible verses
      const zhParsed = targetNote.chineseParsed || {};
      for (const s of zhParsed.sentences || []) {
        const clean = cleanChineseForTTS(s.zh);
        tracks.push({
          title: s.zh,
          subtitle: s.ko || s.pinyin || '핵심 암송 문장',
          steps: [
            ...(s.ko ? [{ lang: 'ko-KR', text: s.ko, pause: 450 }] : []),
            { lang: 'zh-CN', text: clean, pause: 850 },
            { lang: 'zh-CN', text: clean, pause: 700 }
          ]
        });
      }
      for (const v of zhParsed.verses || []) {
        const clean = cleanChineseForTTS(v.zh);
        const vLabel = /^\d+$/.test(String(v.verse)) ? `${v.verse}절` : v.verse;
        tracks.push({
          title: `${vLabel} · ${v.zh}`,
          subtitle: v.ko || v.pinyin || targetNote.scripture,
          steps: [
            ...(v.ko ? [{ lang: 'ko-KR', text: `${vLabel}. ${v.ko}`, pause: 450 }] : [{ lang: 'ko-KR', text: vLabel, pause: 350 }]),
            { lang: 'zh-CN', text: clean, pause: 850 },
            { lang: 'zh-CN', text: clean, pause: 700 }
          ]
        });
      }
    }

    return tracks;
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !carState.wakeLock) {
        carState.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      // Ignore if unsupported
    }
  }

  function releaseWakeLock() {
    if (carState.wakeLock) {
      carState.wakeLock.release().catch(() => {});
      carState.wakeLock = null;
    }
  }

  function stopCarPlaybackOnly() {
    carState.playing = false;
    $('car-play').textContent = '▶';
    $('btn-car-audio').classList.remove('playing');
    releaseWakeLock();
  }

  function updateCarUI() {
    const t = carState.tracks[carState.index];
    $('car-now-playing').textContent = t ? t.title : '재생할 항목이 없습니다';
    $('car-sub-text').textContent = t ? t.subtitle : '';
    $('car-track-index').textContent = carState.tracks.length
      ? `${carState.index + 1} / ${carState.tracks.length}`
      : '0 / 0';
    $('car-play').textContent = carState.playing ? '⏸' : '▶';
    $('car-speed').textContent = `${carState.rate.toFixed(2).replace(/0$/, '')}x`;
    $('btn-car-audio').classList.toggle('playing', carState.playing);
    document.querySelectorAll('.car-mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === carState.mode);
    });
  }

  async function runCarLoop() {
    stopSpeech();
    const token = carState.sessionToken;
    carState.playing = true;
    updateCarUI();
    await requestWakeLock();

    while (carState.playing && carState.index < carState.tracks.length) {
      if (token !== carState.sessionToken) return;
      updateCarUI();
      const track = carState.tracks[carState.index];
      for (const step of track.steps) {
        if (!carState.playing || token !== carState.sessionToken) return;
        const rate = step.lang === 'zh-CN' ? carState.rate : Math.min(carState.rate + 0.12, 1.08);
        await speakOnce(step.text, step.lang, rate);
        if (!carState.playing || token !== carState.sessionToken) return;
        if (step.pause) {
          await new Promise((r) => setTimeout(r, step.pause));
        }
      }
      if (!carState.playing || token !== carState.sessionToken) return;
      await new Promise((r) => setTimeout(r, 700));
      carState.index++;
    }

    if (token === carState.sessionToken) {
      carState.index = 0;
      stopCarPlaybackOnly();
      updateCarUI();
    }
  }

  function openCarPlayer(autoPlay = true) {
    carState.open = true;
    $('car-player').classList.remove('hidden');
    carState.tracks = buildCarTracks(carState.mode);
    carState.index = 0;
    updateCarUI();
    if (autoPlay && carState.tracks.length) {
      runCarLoop();
    }
  }

  function closeCarPlayer() {
    stopSpeech();
    stopCarPlaybackOnly();
    carState.open = false;
    $('car-player').classList.add('hidden');
  }

  // ---------- App Startup & Unlock Flow ----------
  async function loadEncryptedBundle() {
    const res = await fetch(`./data.enc.json?t=${Date.now()}`, { cache: 'no-cache' });
    if (!res.ok) throw new Error('데이터 파일을 불러오지 못했습니다.');
    return res.json();
  }

  function showLockScreen() {
    $('app-shell').classList.add('hidden');
    $('lock-screen').classList.remove('hidden');
    $('lock-screen').setAttribute('aria-hidden', 'false');
    setTimeout(() => $('pin-input').focus(), 100);
  }

  function launchUnlockedApp(decrypted) {
    appData = decrypted;
    $('lock-screen').classList.add('hidden');
    $('lock-screen').setAttribute('aria-hidden', 'true');
    $('app-shell').classList.remove('hidden');
    renderHome();
  }

  async function boot() {
    initAppearance();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
    // Pre-warm iOS speechSynthesis voices list
    if ('speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
      window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices();
    }

    try {
      encryptedBundle = await loadEncryptedBundle();
    } catch (err) {
      // Offline fallback attempt without query string
      try {
        const fallback = await fetch('./data.enc.json');
        encryptedBundle = await fallback.json();
      } catch {
        alert('말씀 데이터를 불러올 수 없습니다. 인터넷 연결을 확인해 주세요.');
        return;
      }
    }

    const savedPin = localStorage.getItem(STORAGE_KEYS.PIN);
    if (savedPin) {
      try {
        const decrypted = await decryptPayload(encryptedBundle, savedPin);
        launchUnlockedApp(decrypted);
        return;
      } catch {
        localStorage.removeItem(STORAGE_KEYS.PIN);
      }
    }
    showLockScreen();
  }

  // ---------- Event Listeners ----------
  document.addEventListener('DOMContentLoaded', () => {
    boot();

    $('pin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = $('pin-input').value.trim();
      if (!pin || !encryptedBundle) return;
      $('pin-error').classList.add('hidden');
      $('pin-submit').disabled = true;
      $('pin-submit').textContent = '복호화 중...';
      try {
        const decrypted = await decryptPayload(encryptedBundle, pin);
        localStorage.setItem(STORAGE_KEYS.PIN, pin);
        $('pin-input').value = '';
        launchUnlockedApp(decrypted);
      } catch {
        $('pin-error').classList.remove('hidden');
        $('pin-input').select();
      } finally {
        $('pin-submit').disabled = false;
        $('pin-submit').textContent = '잠금 해제';
      }
    });

    // Global delegated clicks
    document.body.addEventListener('click', (e) => {
      const speakBtn = e.target.closest('[data-speak-zh]');
      if (speakBtn) {
        e.stopPropagation();
        const zh = speakBtn.getAttribute('data-speak-zh');
        const rate = parseFloat(speakBtn.getAttribute('data-rate') || '0.92');
        const repeat = parseInt(speakBtn.getAttribute('data-repeat') || '1', 10);
        speakPhrase(zh, rate, repeat);
        return;
      }

      const checkBtn = e.target.closest('[data-toggle-check]');
      if (checkBtn) {
        e.stopPropagation();
        const id = checkBtn.getAttribute('data-toggle-check');
        toggleCheck(id);
        if (currentNoteId) {
          const note = appData.notes.find((n) => n.id === currentNoteId);
          if (note) renderDetailTabContent(note);
        } else {
          renderHome($('search-input').value);
        }
        return;
      }

      const openCard = e.target.closest('[data-open-note]');
      if (openCard) {
        openNote(openCard.getAttribute('data-open-note'), 'qt');
        return;
      }

      const blurredMeaning = e.target.closest('.meaning-line');
      if (blurredMeaning && !showMeaning) {
        blurredMeaning.classList.toggle('revealed');
      }
    });

    $('btn-back').addEventListener('click', closeNote);

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentTab = btn.dataset.tab;
        updateDetailTabUI();
        const note = appData.notes.find((n) => n.id === currentNoteId);
        if (note) renderDetailTabContent(note);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    $('toggle-pinyin').addEventListener('click', () => {
      showPinyin = !showPinyin;
      localStorage.setItem(STORAGE_KEYS.PINYIN, showPinyin ? '1' : '0');
      updateDetailTabUI();
    });

    $('toggle-meaning').addEventListener('click', () => {
      showMeaning = !showMeaning;
      localStorage.setItem(STORAGE_KEYS.MEANING, showMeaning ? '1' : '0');
      updateDetailTabUI();
    });

    $('btn-theme').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') || 'light';
      const next = cur === 'dark' ? 'light' : 'dark';
      localStorage.setItem(STORAGE_KEYS.THEME, next);
      applyTheme(next);
    });

    $('btn-font').addEventListener('click', () => {
      const cur = document.body.getAttribute('data-font') || 'md';
      const next = FONT_STEPS[(FONT_STEPS.indexOf(cur) + 1) % FONT_STEPS.length];
      localStorage.setItem(STORAGE_KEYS.FONT, next);
      applyFont(next);
    });

    $('search-input').addEventListener('input', (e) => {
      const val = e.target.value;
      $('search-clear').classList.toggle('hidden', !val);
      renderHome(val);
    });

    $('search-clear').addEventListener('click', () => {
      $('search-input').value = '';
      $('search-clear').classList.add('hidden');
      renderHome('');
    });

    // Car Audio Player Controls
    $('btn-car-audio').addEventListener('click', () => {
      if (carState.open) {
        closeCarPlayer();
      } else {
        openCarPlayer(true);
      }
    });

    $('car-close').addEventListener('click', closeCarPlayer);

    document.querySelectorAll('.car-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        carState.mode = btn.dataset.mode;
        carState.tracks = buildCarTracks(carState.mode);
        carState.index = 0;
        runCarLoop();
      });
    });

    $('car-play').addEventListener('click', () => {
      if (carState.playing) {
        stopSpeech();
        stopCarPlaybackOnly();
      } else {
        if (!carState.tracks.length) {
          carState.tracks = buildCarTracks(carState.mode);
        }
        runCarLoop();
      }
    });

    $('car-prev').addEventListener('click', () => {
      if (!carState.tracks.length) return;
      carState.index = (carState.index - 1 + carState.tracks.length) % carState.tracks.length;
      runCarLoop();
    });

    $('car-next').addEventListener('click', () => {
      if (!carState.tracks.length) return;
      carState.index = (carState.index + 1) % carState.tracks.length;
      runCarLoop();
    });

    $('car-speed').addEventListener('click', () => {
      const speeds = [0.75, 0.85, 1.0];
      const idx = speeds.indexOf(carState.rate);
      carState.rate = speeds[(idx + 1) % speeds.length];
      updateCarUI();
    });

    $('btn-refresh').addEventListener('click', () => window.location.reload());
    $('btn-install-help').addEventListener('click', () => $('install-modal').classList.remove('hidden'));
    $('install-modal-close').addEventListener('click', () => $('install-modal').classList.add('hidden'));
    $('install-modal').addEventListener('click', (e) => {
      if (e.target === $('install-modal')) $('install-modal').classList.add('hidden');
    });

    $('btn-lock-reset').addEventListener('click', () => {
      stopSpeech();
      localStorage.removeItem(STORAGE_KEYS.PIN);
      showLockScreen();
    });
  });
})();
