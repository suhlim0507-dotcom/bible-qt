(() => {
  'use strict';

  const STORAGE_KEYS = {
    PIN: 'bible_qt_saved_pin_v1',
    CHECKS: 'bible_qt_checks_v1',
    THEME: 'bible_qt_theme_v1',
    FONT: 'bible_qt_font_v1',
    PINYIN: 'bible_qt_pinyin_v1',
    MEANING: 'bible_qt_meaning_v1',
    BOOKMARKS: 'bible_qt_bookmarks_v1',
    MEMOS: 'bible_qt_memos_v1',
    SHARE_PREFS: 'bible_qt_share_prefs_v1'
  };

  const FONT_STEPS = ['sm', 'md', 'lg', 'xl'];
  const FONT_LABELS = { sm: '가-', md: '가', lg: '가+', xl: '특대' };

  let appData = null; // Decrypted payload: { generatedAt, notes: [...] }
  let encryptedBundle = null;
  let currentNoteId = null;
  let currentTab = 'qt';
  let homeTab = 'notes'; // 'notes' | 'saved'
  let heroCursor = null; // { noteId, dayIdx } or null (= auto Today)
  let editingMemoDayId = null;

  let showPinyin = localStorage.getItem(STORAGE_KEYS.PINYIN) !== '0';
  let showMeaning = localStorage.getItem(STORAGE_KEYS.MEANING) !== '0';

  // Share Registry (maps short DOM data-share-key -> rich payload object)
  let shareRegistry = new Map();
  let shareSeq = 0;

  // Share Modal State
  const savedSharePrefs = (() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.SHARE_PREFS) || '{}');
    } catch {
      return {};
    }
  })();

  let shareState = {
    payload: null,
    view: 'card', // 'card' | 'text'
    lang: savedSharePrefs.lang || 'both', // 'both' | 'ko' | 'zh'
    includePinyin: savedSharePrefs.includePinyin !== false,
    includeMeditation: true,
    includeMemo: true,
    cardTheme: savedSharePrefs.cardTheme || 'forest', // 'forest' | 'gold' | 'night'
    textDirty: false
  };

  // Text Selection State
  let activeSelectionText = '';
  let selectionTimer = null;

  // Toast Timer
  let toastTimer = null;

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

  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 2300);
  }

  function registerSharePayload(payload) {
    const key = `s_${++shareSeq}`;
    shareRegistry.set(key, payload);
    return key;
  }

  function resetShareRegistryIfHome() {
    if (!currentNoteId && shareSeq > 4000) {
      shareRegistry.clear();
      shareSeq = 0;
    }
  }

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

  // ---------- Checkboxes, Bookmarks & Personal Memos ----------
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

  function getBookmarksMap() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.BOOKMARKS) || '{}');
    } catch {
      return {};
    }
  }

  function saveBookmarksMap(map) {
    localStorage.setItem(STORAGE_KEYS.BOOKMARKS, JSON.stringify(map));
  }

  function isBookmarked(bmId) {
    return Boolean(bmId && getBookmarksMap()[bmId]);
  }

  function toggleBookmark(payload) {
    if (!payload || !payload.bookmarkId) return false;
    const map = getBookmarksMap();
    const id = payload.bookmarkId;
    let added = false;
    if (map[id]) {
      delete map[id];
      showToast('좋은 구절 보관함에서 해제했습니다');
    } else {
      map[id] = {
        ...payload,
        savedAt: Date.now()
      };
      added = true;
      showToast('⭐ 좋은 구절 보관함에 저장했습니다');
    }
    saveBookmarksMap(map);
    updateSavedCountBadge();
    return added;
  }

  function getBookmarksList() {
    const map = getBookmarksMap();
    return Object.values(map).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  }

  function updateSavedCountBadge() {
    const count = Object.keys(getBookmarksMap()).length;
    const badge = $('saved-count-badge');
    if (!badge) return;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
  }

  function getMemosMap() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEYS.MEMOS) || '{}');
    } catch {
      return {};
    }
  }

  function getMemo(dayId) {
    return String(getMemosMap()[dayId] || '').trim();
  }

  function setMemo(dayId, text) {
    const map = getMemosMap();
    const trimmed = String(text || '').trim();
    if (trimmed) {
      map[dayId] = trimmed;
    } else {
      delete map[dayId];
    }
    localStorage.setItem(STORAGE_KEYS.MEMOS, JSON.stringify(map));
  }

  // ---------- Speech Synthesis (Chinese & Korean) ----------
  function hasChinese(str) {
    return /[\u4e00-\u9fff]/.test(str || '');
  }

  function pickVoice(langPrefix) {
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    const exact = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(langPrefix.toLowerCase()));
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

  function stripPlainMd(s) {
    return String(s || '')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
  }

  function cleanChineseForTTS(raw) {
    return String(raw || '')
      .replace(/[`*_]/g, '')
      .replace(/\(.*?\)/g, '')
      .replace(/\[.*?\]/g, '')
      .trim();
  }

  function normalizeZhCompare(raw) {
    return String(raw || '').replace(/[\s\p{P}]/gu, '');
  }

  // Extracts Korean translation of QT Day's Chinese reading sentence (from 「뜻: ...」 or note's parsed Chinese items)
  function resolveQtKoAndMeditation(note, item) {
    let rawMed = String(item.meditation || '').trim();
    let ko = '';

    const bracketMatch =
      rawMed.match(/^「\s*뜻\s*:\s*([^」]+)」\s*(.*)$/) ||
      rawMed.match(/^\[\s*뜻\s*:\s*([^\]]+)\]\s*(.*)$/);
    if (bracketMatch) {
      ko = bracketMatch[1].trim();
      rawMed = bracketMatch[2].trim();
    }

    if (!ko && item.zh && note && note.chineseParsed) {
      const target = normalizeZhCompare(item.zh);
      const candidates = [
        ...(note.chineseParsed.sentences || []),
        ...(note.chineseParsed.verses || [])
      ];
      for (const c of candidates) {
        if (!c.zh || !c.ko) continue;
        const cz = normalizeZhCompare(c.zh);
        if (cz && (cz === target || cz.includes(target) || target.includes(cz))) {
          ko = stripPlainMd(c.ko);
          break;
        }
      }
    }

    return { ko, meditation: rawMed };
  }

  // ---------- Share Payload Builders ----------
  function buildQtSharePayload(note, item) {
    const { ko, meditation } = resolveQtKoAndMeditation(note, item);
    return {
      bookmarkId: `qt__${item.id}`,
      kind: 'qt',
      noteId: note.id,
      noteTab: 'qt',
      badge: `🌅 아침 QT · ${note.scripture || note.date}`,
      title: item.heading,
      subtitle: `${note.sermonTitle || note.title} (${note.date})`,
      zh: cleanChineseForTTS(item.zh || ''),
      pinyin: item.pinyin || '',
      ko,
      meditation: stripPlainMd(meditation),
      prayer: stripPlainMd(item.prayer || ''),
      memoDayId: item.id,
      bodyLines: [],
      dateLabel: note.date || ''
    };
  }

  function buildVerseSharePayload(note, v, idx) {
    const vLabel = /^\d+$/.test(String(v.verse))
      ? `${note.scripture ? note.scripture.split(/[:\s]/)[0] + ' ' : ''}${v.verse}절`
      : v.verse;
    return {
      bookmarkId: `verse__${note.id}__${idx}_${v.verse}`,
      kind: 'verse',
      noteId: note.id,
      noteTab: 'chinese',
      badge: `📜 성경 말씀 · ${note.sermonTitle || note.date}`,
      title: vLabel,
      subtitle: `${note.sermonTitle || note.title} (${note.date})`,
      zh: cleanChineseForTTS(v.zh || ''),
      pinyin: v.pinyin || '',
      ko: stripPlainMd(v.ko || ''),
      meditation: '',
      prayer: '',
      memoDayId: '',
      bodyLines: [],
      dateLabel: note.date || ''
    };
  }

  function buildSentenceSharePayload(note, s, idx) {
    return {
      bookmarkId: `sent__${note.id}__${idx}`,
      kind: 'sentence',
      noteId: note.id,
      noteTab: 'chinese',
      badge: `🗣️ 핵심 신앙 문장 · ${note.scripture || note.date}`,
      title: `${note.sermonTitle || '오늘의 말씀'} — 핵심 문장 ${idx + 1}`,
      subtitle: `${note.sermonTitle || note.title} (${note.date})`,
      zh: cleanChineseForTTS(s.zh || ''),
      pinyin: s.pinyin || '',
      ko: stripPlainMd(s.ko || ''),
      meditation: '',
      prayer: '',
      memoDayId: '',
      bodyLines: [],
      dateLabel: note.date || ''
    };
  }

  function extractCleanBulletsFromMd(md, maxLines = 6) {
    const lines = String(md || '').split('\n');
    const out = [];
    for (const raw of lines) {
      const t = raw.trim();
      if (!t || /^---+$/.test(t) || t.includes('|---') || /^\|[\s:-]+\|/.test(t)) continue;
      if (t.startsWith('|')) continue; // skip raw table rows in summary card
      const cleaned = stripPlainMd(
        t
          .replace(/^#{1,4}\s+/, '')
          .replace(/^>\s?/, '')
          .replace(/^[-*]\s+/, '• ')
          .replace(/^\d+\.\s+/, (m) => m)
      );
      if (cleaned) out.push(cleaned);
      if (out.length >= maxLines) break;
    }
    return out;
  }

  function buildSermonSummarySharePayload(note) {
    const sermonMd = note.sections.sermon || '';
    const h3Headings = [];
    for (const line of sermonMd.split('\n')) {
      const m = line.trim().match(/^###\s+(.+)$/);
      if (m) h3Headings.push(`• ${stripPlainMd(m[1])}`);
    }
    const bodyLines = [];
    if (note.confession) {
      bodyLines.push(`💡 ${stripPlainMd(note.confession)}`);
    }
    if (h3Headings.length) {
      bodyLines.push(...h3Headings.slice(0, 6));
    } else {
      bodyLines.push(...extractCleanBulletsFromMd(sermonMd, 5));
    }

    // Also attach the first verse or first QT Chinese line if available
    const firstVerse = (note.chineseParsed?.verses || [])[0];
    const firstSent = (note.chineseParsed?.sentences || [])[0];
    const pick = firstVerse || firstSent || null;

    return {
      bookmarkId: `sermon__${note.id}`,
      kind: 'sermon',
      noteId: note.id,
      noteTab: 'sermon',
      badge: `📖 ${note.category || '예배 말씀'} 요약 · ${note.date}`,
      title: note.sermonTitle || note.title,
      subtitle: note.scripture ? `본문: ${note.scripture}` : note.date,
      zh: pick ? cleanChineseForTTS(pick.zh || '') : '',
      pinyin: pick ? pick.pinyin || '' : '',
      ko: pick ? stripPlainMd(pick.ko || '') : '',
      meditation: '',
      prayer: '',
      memoDayId: '',
      bodyLines,
      dateLabel: note.date || ''
    };
  }

  function buildSermonParagraphSharePayload(note, headingText, blockMd, idx) {
    const bodyLines = extractCleanBulletsFromMd(blockMd, 6);
    return {
      bookmarkId: `para__${note.id}__${idx}`,
      kind: 'selection',
      noteId: note.id,
      noteTab: 'sermon',
      badge: `📖 말씀 묵상 노트 · ${note.scripture || note.date}`,
      title: stripPlainMd(headingText),
      subtitle: `${note.sermonTitle || note.title} (${note.date})`,
      zh: '',
      pinyin: '',
      ko: '',
      meditation: '',
      prayer: '',
      memoDayId: '',
      bodyLines,
      dateLabel: note.date || ''
    };
  }

  function buildSelectionSharePayload(note, selectedText) {
    const lines = String(selectedText || '')
      .split(/\r?\n/)
      .map((l) => l.replace(/🔊/g, '').trim())
      .filter(Boolean);
    return {
      bookmarkId: '',
      kind: 'selection',
      noteId: note ? note.id : '',
      noteTab: currentTab,
      badge: `✨ 말씀 구절 나눔${note && note.scripture ? ' · ' + note.scripture : ''}`,
      title: note ? note.sermonTitle || note.title : '말씀 · 중국어 QT',
      subtitle: note ? `${note.date}${note.category ? ' · ' + note.category : ''}` : '',
      zh: '',
      pinyin: '',
      ko: '',
      meditation: '',
      prayer: '',
      memoDayId: '',
      bodyLines: lines.slice(0, 8),
      dateLabel: note ? note.date : ''
    };
  }

  // ---------- Markdown Rendering ----------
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

  function renderMarkdownBlocks(markdown, noteForShare = null) {
    const lines = String(markdown || '').split('\n');
    const out = [];
    let i = 0;
    let h3Idx = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i++;
        continue;
      }

      // Headings
      const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        const rawLevel = hMatch[1].length;
        const level = Math.min(Math.max(rawLevel, 2), 4);
        const hText = hMatch[2].trim();

        // For ### subheadings inside Sermon view, attach a paragraph share button
        if (rawLevel === 3 && noteForShare) {
          let j = i + 1;
          const chunk = [];
          while (j < lines.length && !/^#{1,3}\s+/.test(lines[j])) {
            chunk.push(lines[j]);
            j++;
          }
          const payload = buildSermonParagraphSharePayload(noteForShare, hText, chunk.join('\n'), h3Idx++);
          const shareKey = registerSharePayload(payload);
          out.push(`
            <div class="sermon-h3-row">
              <h3>${renderInline(hText)}</h3>
              <button type="button" class="para-share-btn" data-open-share="${shareKey}" title="이 단락 공유">📤 공유</button>
            </div>
          `);
        } else {
          out.push(`<h${level}>${renderInline(hText)}</h${level}>`);
        }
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

  // ---------- Personal Memo Sub-Component ----------
  function renderMemoBoxHTML(dayId) {
    const saved = getMemo(dayId);
    if (editingMemoDayId === dayId) {
      return `
        <div class="qt-memo-box">
          <div class="qt-memo-editor">
            <textarea class="qt-memo-input" id="memo-input-${esc(dayId)}" rows="2" placeholder="오늘 마음에 와닿은 한 줄 적용이나 기도 제목을 적어 보세요...">${esc(saved)}</textarea>
            <div class="qt-memo-editor-btns">
              <button type="button" class="icon-pill-sm" data-cancel-memo="${esc(dayId)}">취소</button>
              <button type="button" class="icon-pill-sm share-btn" data-save-memo="${esc(dayId)}">✓ 저장</button>
            </div>
          </div>
        </div>
      `;
    }
    if (saved) {
      return `
        <div class="qt-memo-box">
          <div class="qt-memo-display">
            <div class="qt-memo-text"><strong>✍️ 내 묵상</strong> ${esc(saved)}</div>
            <button type="button" class="icon-pill-sm" data-edit-memo="${esc(dayId)}">수정</button>
          </div>
        </div>
      `;
    }
    return `
      <div class="qt-memo-box">
        <button type="button" class="qt-memo-trigger" data-edit-memo="${esc(dayId)}">✍️ 내 한 줄 묵상 · 기도 메모 남기기</button>
      </div>
    `;
  }

  // ---------- Find Today's Active QT Item ----------
  function findAutoTodayQT() {
    if (!appData || !appData.notes || !appData.notes.length) return null;

    const now = new Date();
    const mmdd = `${now.getMonth() + 1}/${now.getDate()}`;
    const mmddPadded = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`;

    for (const note of appData.notes) {
      const days = note.qtDays || [];
      for (let idx = 0; idx < days.length; idx++) {
        if (days[idx].dateHint === mmdd || days[idx].dateHint === mmddPadded) {
          return { note, item: days[idx], dayIdx: idx, isAutoToday: true };
        }
      }
    }

    const latest = appData.notes[0];
    if (latest && latest.qtDays && latest.qtDays.length) {
      let idx = latest.qtDays.findIndex((d) => !isChecked(d.id));
      if (idx < 0) idx = 0;
      return { note: latest, item: latest.qtDays[idx], dayIdx: idx, isAutoToday: true };
    }
    return null;
  }

  function findHeroQT() {
    const autoPick = findAutoTodayQT();
    if (!autoPick) return null;
    if (!heroCursor) return autoPick;

    const note = appData.notes.find((n) => n.id === heroCursor.noteId);
    if (!note || !note.qtDays || !note.qtDays[heroCursor.dayIdx]) {
      heroCursor = null;
      return autoPick;
    }
    const isSameAsAuto =
      autoPick.note.id === note.id && autoPick.dayIdx === heroCursor.dayIdx;
    return {
      note,
      item: note.qtDays[heroCursor.dayIdx],
      dayIdx: heroCursor.dayIdx,
      isAutoToday: isSameAsAuto
    };
  }

  function stepHeroDay(delta) {
    const cur = findHeroQT();
    if (!cur) return;
    const days = cur.note.qtDays || [];
    if (!days.length) return;
    const nextIdx = (cur.dayIdx + delta + days.length) % days.length;
    heroCursor = { noteId: cur.note.id, dayIdx: nextIdx };
    renderHome($('search-input').value);
  }

  // ---------- Render Home View ----------
  function renderSavedBookmarksHTML(q) {
    const all = getBookmarksList();
    const filtered = all.filter((b) => {
      if (!q) return true;
      const hay = `${b.title || ''} ${b.subtitle || ''} ${b.zh || ''} ${b.ko || ''} ${b.meditation || ''} ${b.prayer || ''} ${(b.bodyLines || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });

    $('notes-count').textContent = `저장 ${filtered.length}개`;

    if (!filtered.length) {
      return `
        <div class="prose-card saved-empty">
          ${
            q
              ? '검색어와 일치하는 저장 구절이 없습니다.'
              : '아직 저장한 좋은 구절이 없습니다.<br/>아침 QT나 중국어 성경 구절에서 <strong>☆ 저장</strong>을 누르면 이곳에 모여 언제든 다시 듣고 공유할 수 있습니다.'
          }
        </div>
      `;
    }

    return filtered
      .map((b) => {
        const shareKey = registerSharePayload(b);
        const cleanZh = esc(cleanChineseForTTS(b.zh || ''));
        return `
          <div class="verse-card">
            <div class="verse-card-top">
              <span class="verse-num">${esc(b.badge || '⭐ 좋은 구절')}</span>
              <div class="qt-day-actions">
                ${
                  b.zh
                    ? `<button type="button" class="icon-pill-sm" data-speak-zh="${cleanZh}" data-rate="0.9">🔊 듣기</button>`
                    : ''
                }
                <button type="button" class="icon-pill-sm share-btn" data-open-share="${shareKey}">📤 공유</button>
                <button type="button" class="icon-pill-sm bookmarked" data-toggle-bookmark="${shareKey}" title="저장 해제">★</button>
              </div>
            </div>
            <div style="font-weight:700;font-size:0.98rem;margin:4px 0 6px">${esc(b.title || '')}</div>
            ${b.zh ? `<div class="zh-large">${esc(b.zh)}</div>` : ''}
            ${b.pinyin ? `<div class="pinyin-line">${esc(b.pinyin)}</div>` : ''}
            ${b.ko ? `<div class="meaning-line" style="font-size:0.92rem;color:var(--text-secondary);margin-top:4px">${esc(b.ko)}</div>` : ''}
            ${b.meditation ? `<div class="qt-meta-row"><strong>묵상</strong>${esc(b.meditation)}</div>` : ''}
            ${b.prayer ? `<div class="qt-meta-row"><strong>기도</strong>${esc(b.prayer)}</div>` : ''}
            ${
              b.bodyLines && b.bodyLines.length
                ? `<div class="qt-meta-row" style="color:var(--text-secondary)">${b.bodyLines.map((l) => esc(l)).join('<br/>')}</div>`
                : ''
            }
            <div class="saved-card-footer">
              <span class="date-label">${esc(b.subtitle || '')}</span>
              ${
                b.noteId
                  ? `<button type="button" class="hero-open-link" data-open-note="${esc(b.noteId)}" data-open-tab="${esc(b.noteTab || 'qt')}">원문 보기 →</button>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderHome(filterText = '') {
    if (!appData) return;
    resetShareRegistryIfHome();
    updateSavedCountBadge();

    const q = filterText.trim().toLowerCase();

    // Update Home segmented buttons
    $('home-tab-notes').classList.toggle('active', homeTab === 'notes');
    $('home-tab-notes').setAttribute('aria-selected', homeTab === 'notes' ? 'true' : 'false');
    $('home-tab-saved').classList.toggle('active', homeTab === 'saved');
    $('home-tab-saved').setAttribute('aria-selected', homeTab === 'saved' ? 'true' : 'false');

    // Hero Today QT Card (hide while searching or on Saved tab)
    const heroEl = $('today-hero');
    const todayPick = !q && homeTab === 'notes' ? findHeroQT() : null;
    if (todayPick) {
      const { note, item, dayIdx, isAutoToday } = todayPick;
      const done = isChecked(item.id);
      const cleanZh = esc(cleanChineseForTTS(item.zh));
      const sharePayload = buildQtSharePayload(note, item);
      const shareKey = registerSharePayload(sharePayload);
      const saved = isBookmarked(sharePayload.bookmarkId);
      const totalDays = (note.qtDays || []).length;

      heroEl.innerHTML = `
        <div class="hero-card">
          <div class="hero-nav-row">
            <div class="hero-eyebrow" style="margin-bottom:0">
              <span>🌅 ${isAutoToday ? '오늘의 아침 QT' : `아침 QT (${dayIdx + 1}/${totalDays})`} · ${esc(note.scripture || note.date)}</span>
            </div>
            ${
              totalDays > 1
                ? `<div class="hero-stepper">
                    <button type="button" class="step-mini-btn" data-hero-step="-1" aria-label="이전 날 QT">‹</button>
                    ${!isAutoToday ? `<button type="button" class="step-mini-btn" data-hero-today="1">오늘</button>` : ''}
                    <button type="button" class="step-mini-btn" data-hero-step="1" aria-label="다음 날 QT">›</button>
                  </div>`
                : ''
            }
          </div>
          <h2 class="hero-day-title">${esc(item.heading)}</h2>
          ${
            item.zh
              ? `<div class="zh-speech-box">
                  <div class="zh-large">${esc(item.zh)}</div>
                  ${item.pinyin ? `<div class="pinyin-line">${esc(item.pinyin)}</div>` : ''}
                  <div class="tts-bar">
                    <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.92">🔊 발음</button>
                    <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.72">🐢 느리게</button>
                    <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.85" data-repeat="3">🔁 3회</button>
                  </div>
                </div>`
              : ''
          }
          ${item.meditation ? `<div class="qt-meta-row"><strong>묵상</strong>${renderInline(item.meditation)}</div>` : ''}
          ${item.prayer ? `<div class="qt-meta-row"><strong>기도</strong>${renderInline(item.prayer)}</div>` : ''}
          ${renderMemoBoxHTML(item.id)}
          <div class="hero-actions">
            <button type="button" class="check-pill ${done ? 'done' : ''}" data-toggle-check="${esc(item.id)}">
              ${done ? '✓ QT완료' : '○ QT완료'}
            </button>
            <div class="hero-actions-right">
              <button type="button" class="action-chip-btn ${saved ? 'bookmarked' : ''}" data-toggle-bookmark="${shareKey}" title="좋은 구절 보관">
                ${saved ? '★ 저장' : '☆ 저장'}
              </button>
              <button type="button" class="action-chip-btn share-accent" data-open-share="${shareKey}">
                📤 공유
              </button>
              <button type="button" class="hero-open-link" data-open-note="${esc(note.id)}">전체 →</button>
            </div>
          </div>
        </div>
      `;
      heroEl.classList.remove('hidden');
    } else {
      heroEl.innerHTML = '';
      heroEl.classList.add('hidden');
    }

    const listEl = $('notes-list');
    const savedEl = $('saved-list');

    if (homeTab === 'saved') {
      listEl.classList.add('hidden');
      savedEl.classList.remove('hidden');
      savedEl.innerHTML = renderSavedBookmarksHTML(q);
    } else {
      savedEl.classList.add('hidden');
      listEl.classList.remove('hidden');

      const filtered = appData.notes.filter((n) => {
        if (!q) return true;
        return (n.searchText || '').toLowerCase().includes(q);
      });

      $('notes-count').textContent = `총 ${filtered.length}편`;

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
    }

    if (appData.generatedAt) {
      const d = new Date(appData.generatedAt);
      $('sync-timestamp').textContent = `최근 옵시디언 동기화: ${d.toLocaleDateString('ko-KR')} ${d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`;
    }
  }

  // ---------- Render Detail View ----------
  function renderDetailHeader(note) {
    const sermonSharePayload = buildSermonSummarySharePayload(note);
    const shareKey = registerSharePayload(sermonSharePayload);
    const saved = isBookmarked(sermonSharePayload.bookmarkId);

    $('detail-header-card').innerHTML = `
      <div class="detail-head-top">
        <div class="badge-group">
          ${note.category ? `<span class="cat-badge">${esc(note.category)}</span>` : ''}
          <span class="date-label">${esc(note.date)}</span>
        </div>
        <div class="qt-day-actions">
          <button type="button" class="icon-pill-sm ${saved ? 'bookmarked' : ''}" data-toggle-bookmark="${shareKey}" title="설교 요약 저장">
            ${saved ? '★' : '☆'}
          </button>
          <button type="button" class="icon-pill-sm share-btn" data-open-share="${shareKey}">
            📤 요약 공유
          </button>
        </div>
      </div>
      <h1 class="detail-title">${esc(note.sermonTitle || note.title)}</h1>
      <div class="detail-callout">
        ${note.headerLines.map((l) => `<p>${renderInline(l)}</p>`).join('')}
      </div>
    `;
  }

  function openNote(noteId, tab = 'qt') {
    const note = (appData?.notes || []).find((n) => n.id === noteId);
    if (!note) return;

    currentNoteId = noteId;
    currentTab = tab;

    if (currentTab === 'qt' && (!note.qtDays || !note.qtDays.length)) {
      currentTab = 'all';
    }

    $('home-view').classList.add('hidden');
    $('detail-view').classList.remove('hidden');
    $('btn-back').classList.remove('hidden');
    $('brand-title').classList.add('hidden');
    $('detail-tabs').classList.remove('hidden');

    renderDetailHeader(note);
    updateDetailTabUI();
    renderDetailTabContent(note);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function closeNote() {
    currentNoteId = null;
    hideSelectionBar();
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
            const sharePayload = buildQtSharePayload(note, item);
            const shareKey = registerSharePayload(sharePayload);
            const saved = isBookmarked(sharePayload.bookmarkId);

            return `
              <div class="qt-day-card ${done ? 'completed' : ''}" data-day-card="${esc(item.id)}">
                <div class="qt-day-top">
                  <div class="qt-day-head" data-toggle-check="${esc(item.id)}" style="flex:1">
                    <span class="qt-checkbox">${done ? '✓' : ''}</span>
                    <div class="qt-day-heading">${esc(item.heading)}</div>
                  </div>
                  <div class="qt-day-actions">
                    <button type="button" class="icon-pill-sm ${saved ? 'bookmarked' : ''}" data-toggle-bookmark="${shareKey}" title="좋은 구절 저장">
                      ${saved ? '★' : '☆'}
                    </button>
                    <button type="button" class="icon-pill-sm share-btn" data-open-share="${shareKey}" title="이 QT 공유">
                      📤 공유
                    </button>
                  </div>
                </div>
                ${
                  item.zh
                    ? `<div class="zh-speech-box">
                        <div class="zh-large">${esc(item.zh)}</div>
                        ${item.pinyin ? `<div class="pinyin-line">${esc(item.pinyin)}</div>` : ''}
                        <div class="tts-bar">
                          <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.92">🔊 발음</button>
                          <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.72">🐢 느리게</button>
                          <button type="button" class="tts-btn" data-speak-zh="${cleanZh}" data-rate="0.85" data-repeat="3">🔁 3회</button>
                        </div>
                      </div>`
                    : ''
                }
                ${item.meditation ? `<div class="qt-meta-row"><strong>묵상</strong>${renderInline(item.meditation)}</div>` : ''}
                ${item.prayer ? `<div class="qt-meta-row"><strong>기도</strong>${renderInline(item.prayer)}</div>` : ''}
                ${renderMemoBoxHTML(item.id)}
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
              .map((v, idx) => {
                const cleanZh = esc(cleanChineseForTTS(v.zh));
                const payload = buildVerseSharePayload(note, v, idx);
                const shareKey = registerSharePayload(payload);
                const saved = isBookmarked(payload.bookmarkId);
                return `
                  <div class="verse-card">
                    <div class="verse-card-top">
                      <span class="verse-num">${esc(/^\d+$/.test(String(v.verse)) ? `${v.verse}절` : v.verse)}</span>
                      <div class="qt-day-actions">
                        <button type="button" class="icon-pill-sm" data-speak-zh="${cleanZh}" data-rate="0.9">🔊 듣기</button>
                        <button type="button" class="icon-pill-sm" data-speak-zh="${cleanZh}" data-rate="0.7">🐢</button>
                        <button type="button" class="icon-pill-sm ${saved ? 'bookmarked' : ''}" data-toggle-bookmark="${shareKey}" title="좋은 구절 저장">${saved ? '★' : '☆'}</button>
                        <button type="button" class="icon-pill-sm share-btn" data-open-share="${shareKey}" title="이 구절 공유">📤</button>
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
                const payload = buildSentenceSharePayload(note, s, idx);
                const shareKey = registerSharePayload(payload);
                const saved = isBookmarked(payload.bookmarkId);
                return `
                  <div class="verse-card">
                    <div class="verse-card-top">
                      <span class="verse-num">핵심 ${idx + 1}</span>
                      <div class="qt-day-actions">
                        <button type="button" class="icon-pill-sm" data-speak-zh="${cleanZh}" data-rate="0.9">🔊 발음</button>
                        <button type="button" class="icon-pill-sm" data-speak-zh="${cleanZh}" data-rate="0.82" data-repeat="3">🔁 3회</button>
                        <button type="button" class="icon-pill-sm ${saved ? 'bookmarked' : ''}" data-toggle-bookmark="${shareKey}" title="좋은 구절 저장">${saved ? '★' : '☆'}</button>
                        <button type="button" class="icon-pill-sm share-btn" data-open-share="${shareKey}" title="이 문장 공유">📤</button>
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

    if (!blocks.length && note.sections.chinese) {
      return `<div class="prose-card">${renderMarkdownBlocks(note.sections.chinese)}</div>`;
    }
    if (zhData.notes && zhData.notes.length) {
      blocks.push(`<div class="prose-card">${zhData.notes.map((n) => `<blockquote><p>${renderInline(n)}</p></blockquote>`).join('')}</div>`);
    }
    return blocks.join('\n');
  }

  function renderDetailTabContent(note) {
    renderDetailHeader(note);
    const body = $('detail-body');
    if (currentTab === 'qt') {
      body.innerHTML = renderQTListHTML(note);
    } else if (currentTab === 'chinese') {
      body.innerHTML = renderChineseSectionHTML(note);
    } else if (currentTab === 'sermon') {
      body.innerHTML = `<div class="prose-card">${renderMarkdownBlocks(note.sections.sermon || note.cleanBody, note)}</div>`;
    } else {
      body.innerHTML = `
        <div class="prose-card" style="margin-bottom:18px">
          <h2>📖 1. 성경 공부 & 설교 핵심 정리</h2>
          ${renderMarkdownBlocks(note.sections.sermon || '', note)}
        </div>
        ${renderChineseSectionHTML(note)}
        <h2 class="zh-block-title">🌅 3. 매일 아침 QT 체크리스트</h2>
        ${renderQTListHTML(note)}
      `;
    }
  }

  // ---------- Share Sheet & Retina Scripture Card Generator ----------
  function saveSharePrefs() {
    localStorage.setItem(
      STORAGE_KEYS.SHARE_PREFS,
      JSON.stringify({
        lang: shareState.lang,
        includePinyin: shareState.includePinyin,
        cardTheme: shareState.cardTheme
      })
    );
  }

  function getEffectiveShareFields(p) {
    if (!p) return null;
    const hasZh = Boolean(p.zh);
    const hasKo = Boolean(p.ko);
    const lang = hasZh ? shareState.lang : 'ko';

    const showZh = hasZh && (lang === 'both' || lang === 'zh');
    const showPy = showZh && shareState.includePinyin && Boolean(p.pinyin);
    const showKo =
      (hasKo && (lang === 'both' || lang === 'ko')) ||
      (hasKo && lang === 'zh' && !p.meditation && !(p.bodyLines && p.bodyLines.length));

    const showMed = shareState.includeMeditation && lang !== 'zh';
    const med = showMed ? p.meditation : '';
    const pray = showMed ? p.prayer : '';
    const memoText = p.memoDayId ? getMemo(p.memoDayId) : '';
    const memo = shareState.includeMemo && memoText ? memoText : '';
    const bodyLines = Array.isArray(p.bodyLines) ? p.bodyLines : [];

    return {
      badge: p.badge || '✝ 말씀 · QT 나눔',
      title: p.title || '',
      subtitle: p.subtitle || '',
      zh: showZh ? p.zh : '',
      pinyin: showPy ? p.pinyin : '',
      ko: showKo ? p.ko : '',
      meditation: med,
      prayer: pray,
      memo,
      bodyLines
    };
  }

  function composeShareText(p) {
    const f = getEffectiveShareFields(p);
    if (!f) return '';
    const lines = [];

    if (f.badge) lines.push(`[${f.badge.replace(/^[^\w가-힣\u4e00-\u9fff]+\s*/, '')}]`);
    if (f.title) lines.push(`📖 ${f.title}`);
    lines.push('');

    if (f.zh) lines.push(`“${f.zh}”`);
    if (f.pinyin) lines.push(`(${f.pinyin})`);
    if (f.ko) lines.push(f.zh ? `— ${f.ko}` : `“${f.ko}”`);
    if (f.zh || f.pinyin || f.ko) lines.push('');

    if (f.bodyLines.length) {
      for (const bl of f.bodyLines) lines.push(bl);
      lines.push('');
    }

    if (f.meditation) {
      lines.push(`💭 묵상`);
      lines.push(f.meditation);
      lines.push('');
    }

    if (f.prayer) {
      lines.push(`🙏 기도`);
      lines.push(f.prayer);
      lines.push('');
    }

    if (f.memo) {
      lines.push(`✍️ 한 줄 묵상`);
      lines.push(f.memo);
      lines.push('');
    }

    if (f.subtitle) {
      lines.push(`— ${f.subtitle}`);
    }

    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // Smart CJK + Latin/Pinyin Line Wrapper for Canvas
  function wrapCanvasText(ctx, text, maxWidth) {
    const paragraphs = String(text || '').split(/\r?\n/);
    const result = [];
    const closingPunct = /^[。，、！？；：”’》）\]}.,!?;:)]/;

    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) {
        result.push('');
        continue;
      }

      // Tokenize: keep Latin/Pinyin/number words intact with trailing space, split CJK char-by-char
      const tokens =
        trimmed.match(/[A-Za-zÀ-ÿĀ-žǎǐǒǔǚǘǜāēīōūǖ0-9'’“”"/-]+\s*|[\uac00-\ud7a3]+\s*|./gu) || [];

      let line = '';
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const test = line + tok;
        if (ctx.measureText(test).width <= maxWidth || !line) {
          // If a single long Korean/Latin token overflows empty line, break by char
          if (!line && ctx.measureText(tok).width > maxWidth) {
            let sub = '';
            for (const ch of tok) {
              if (ctx.measureText(sub + ch).width > maxWidth && sub) {
                result.push(sub);
                sub = ch;
              } else {
                sub += ch;
              }
            }
            line = sub;
          } else {
            line = test;
          }
        } else {
          // Prevent orphan closing punctuation at start of new line
          if (closingPunct.test(tok.trim()) && line.length > 1) {
            line += tok.trim();
            result.push(line.trimEnd());
            line = '';
          } else {
            result.push(line.trimEnd());
            line = tok.replace(/^\s+/, '');
          }
        }
      }
      if (line.trim()) result.push(line.trimEnd());
    }
    return result;
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  const CARD_THEMES = {
    forest: {
      outerTop: '#F3EFE6',
      outerBottom: '#E7E0D2',
      cardBg: '#FFFDF9',
      cardBorder: '#DED6C6',
      innerBorder: '#EFE9DC',
      quoteBoxBg: '#F4F7F4',
      quoteBoxBorder: '#D5E2DA',
      accent: '#234B3A',
      gold: '#A6782A',
      text: '#1D221F',
      textSub: '#4A544E',
      textMuted: '#858E88',
      tagBg: '#EAF1ED',
      tagText: '#234B3A'
    },
    gold: {
      outerTop: '#FBF4E4',
      outerBottom: '#EFE0C2',
      cardBg: '#FFFEFA',
      cardBorder: '#DFC79A',
      innerBorder: '#F2E6CC',
      quoteBoxBg: '#FBF6EA',
      quoteBoxBorder: '#EAD6AE',
      accent: '#7A531C',
      gold: '#B27D28',
      text: '#261F16',
      textSub: '#574B3A',
      textMuted: '#8F806B',
      tagBg: '#F6ECD6',
      tagText: '#7A531C'
    },
    night: {
      outerTop: '#131A20',
      outerBottom: '#1A2622',
      cardBg: '#1D262B',
      cardBorder: '#354540',
      innerBorder: '#283533',
      quoteBoxBg: '#162023',
      quoteBoxBorder: '#2E423B',
      accent: '#7AC9A4',
      gold: '#E4B76B',
      text: '#F2F5F3',
      textSub: '#C5CFCB',
      textMuted: '#7E8C86',
      tagBg: '#23352E',
      tagText: '#86D3AE'
    }
  };

  function renderShareCardCanvas() {
    const canvas = $('share-canvas');
    if (!canvas || !shareState.payload) return;
    const f = getEffectiveShareFields(shareState.payload);
    if (!f) return;

    const palette = CARD_THEMES[shareState.cardTheme] || CARD_THEMES.forest;
    const dpr = 2; // Crisp 1080px Retina output
    const W = 540;
    const outerPad = 22;
    const cardX = outerPad;
    const cardW = W - outerPad * 2;
    const innerPad = 30;
    const contentX = cardX + innerPad;
    const contentW = cardW - innerPad * 2;

    const fontSans = '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "PingFang SC", sans-serif';
    const fontZh = '"PingFang SC", "Hiragino Sans GB", "Apple SD Gothic Neo", sans-serif';

    const ctx = canvas.getContext('2d');

    // Measure pass to compute dynamic card height
    ctx.font = `700 20px ${fontSans}`;
    const titleLines = f.title ? wrapCanvasText(ctx, f.title, contentW) : [];

    const quoteInnerW = contentW - 32;
    ctx.font = `700 22px ${fontZh}`;
    const zhLines = f.zh ? wrapCanvasText(ctx, f.zh, quoteInnerW) : [];

    ctx.font = `italic 500 14.5px ${fontSans}`;
    const pyLines = f.pinyin ? wrapCanvasText(ctx, f.pinyin, quoteInnerW) : [];

    ctx.font = `600 17px ${fontSans}`;
    const koLines = f.ko ? wrapCanvasText(ctx, f.ko, quoteInnerW) : [];

    const hasQuoteBox = zhLines.length > 0 || pyLines.length > 0 || koLines.length > 0;
    let quoteBoxH = 0;
    if (hasQuoteBox) {
      quoteBoxH += 28; // top+bottom padding
      if (zhLines.length) quoteBoxH += zhLines.length * 33;
      if (pyLines.length) quoteBoxH += (zhLines.length ? 7 : 0) + pyLines.length * 22;
      if (koLines.length) quoteBoxH += (zhLines.length || pyLines.length ? 11 : 0) + koLines.length * 26;
    }

    ctx.font = `500 15.5px ${fontSans}`;
    const bodyWrapped = [];
    for (const bl of f.bodyLines) {
      const wLines = wrapCanvasText(ctx, bl, contentW);
      bodyWrapped.push(...wLines);
    }

    const sections = [];
    if (f.meditation) {
      ctx.font = `500 15.5px ${fontSans}`;
      sections.push({ label: '묵상', lines: wrapCanvasText(ctx, f.meditation, contentW) });
    }
    if (f.prayer) {
      ctx.font = `500 15.5px ${fontSans}`;
      sections.push({ label: '기도', lines: wrapCanvasText(ctx, f.prayer, contentW) });
    }
    if (f.memo) {
      ctx.font = `500 15.5px ${fontSans}`;
      sections.push({ label: '나의 한 줄 묵상', lines: wrapCanvasText(ctx, f.memo, contentW) });
    }

    // Sum total height
    let cursorY = outerPad + 30; // top card padding
    cursorY += 26; // cross + badge row
    if (titleLines.length) {
      cursorY += 10 + titleLines.length * 28;
    }
    if (hasQuoteBox) {
      cursorY += 16 + quoteBoxH;
    }
    if (bodyWrapped.length) {
      cursorY += 16 + bodyWrapped.length * 25;
    }
    for (const sec of sections) {
      cursorY += 16 + 24 + sec.lines.length * 24.5;
    }
    cursorY += 24 + 34; // divider + footer
    const cardH = cursorY - outerPad;
    const H = cardH + outerPad * 2;

    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.scale(dpr, dpr);

    // 1. Outer Background Gradient
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, palette.outerTop);
    grad.addColorStop(1, palette.outerBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // 2. Card Surface & Double Frame
    drawRoundedRect(ctx, cardX, outerPad, cardW, cardH, 20);
    ctx.fillStyle = palette.cardBg;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = palette.cardBorder;
    ctx.stroke();

    drawRoundedRect(ctx, cardX + 7, outerPad + 7, cardW - 14, cardH - 14, 15);
    ctx.lineWidth = 1;
    ctx.strokeStyle = palette.innerBorder;
    ctx.stroke();

    // 3. Top Badge Row (Vector Gold Cross + Badge)
    let y = outerPad + 32;
    ctx.strokeStyle = palette.gold;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(contentX + 6, y + 1);
    ctx.lineTo(contentX + 6, y + 16);
    ctx.moveTo(contentX + 1, y + 6);
    ctx.lineTo(contentX + 11, y + 6);
    ctx.stroke();

    ctx.fillStyle = palette.accent;
    ctx.font = `700 13.5px ${fontSans}`;
    ctx.textBaseline = 'top';
    const cleanBadge = f.badge.replace(/^[^\w가-힣\u4e00-\u9fff]+\s*/, '');
    ctx.fillText(cleanBadge, contentX + 19, y + 2);
    y += 26;

    // 4. Title
    if (titleLines.length) {
      y += 8;
      ctx.fillStyle = palette.text;
      ctx.font = `700 20px ${fontSans}`;
      for (const tl of titleLines) {
        ctx.fillText(tl, contentX, y);
        y += 28;
      }
    }

    // 5. Scripture / Quote Highlight Box
    if (hasQuoteBox) {
      y += 14;
      drawRoundedRect(ctx, contentX, y, contentW, quoteBoxH, 13);
      ctx.fillStyle = palette.quoteBoxBg;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = palette.quoteBoxBorder;
      ctx.stroke();

      let qy = y + 14;
      const qx = contentX + 16;

      if (zhLines.length) {
        ctx.fillStyle = palette.text;
        ctx.font = `700 22px ${fontZh}`;
        for (const zl of zhLines) {
          ctx.fillText(zl, qx, qy);
          qy += 33;
        }
      }

      if (pyLines.length) {
        if (zhLines.length) qy += 6;
        ctx.fillStyle = palette.gold;
        ctx.font = `italic 500 14.5px ${fontSans}`;
        for (const pl of pyLines) {
          ctx.fillText(pl, qx, qy);
          qy += 22;
        }
      }

      if (koLines.length) {
        if (zhLines.length || pyLines.length) qy += 10;
        ctx.fillStyle = zhLines.length ? palette.textSub : palette.text;
        ctx.font = zhLines.length ? `600 16.5px ${fontSans}` : `700 17.5px ${fontSans}`;
        for (const kl of koLines) {
          ctx.fillText(kl, qx, qy);
          qy += 26;
        }
      }

      y += quoteBoxH;
    }

    // 6. Body Lines (Sermon summary / Selected passage)
    if (bodyWrapped.length) {
      y += 16;
      ctx.fillStyle = palette.textSub;
      ctx.font = `500 15.5px ${fontSans}`;
      for (const bl of bodyWrapped) {
        ctx.fillText(bl, contentX, y);
        y += 25;
      }
    }

    // 7. Meditation / Prayer / Personal Memo
    for (const sec of sections) {
      y += 15;
      ctx.font = `700 12.5px ${fontSans}`;
      const pillW = ctx.measureText(sec.label).width + 16;
      drawRoundedRect(ctx, contentX, y, pillW, 21, 6);
      ctx.fillStyle = palette.tagBg;
      ctx.fill();
      ctx.fillStyle = palette.tagText;
      ctx.fillText(sec.label, contentX + 8, y + 4);
      y += 26;

      ctx.fillStyle = palette.textSub;
      ctx.font = `500 15.5px ${fontSans}`;
      for (const sl of sec.lines) {
        ctx.fillText(sl, contentX, y);
        y += 24.5;
      }
    }

    // 8. Footer Divider & Attribution
    y += 18;
    ctx.beginPath();
    ctx.moveTo(contentX, y);
    ctx.lineTo(contentX + contentW, y);
    ctx.strokeStyle = palette.innerBorder;
    ctx.lineWidth = 1;
    ctx.stroke();

    y += 13;
    ctx.fillStyle = palette.textMuted;
    ctx.font = `600 12.5px ${fontSans}`;
    const leftFooter = f.subtitle || shareState.payload.dateLabel || '';
    if (leftFooter) {
      ctx.fillText(leftFooter.slice(0, 38), contentX, y);
    }

    const brand = '말씀 · 중국어 QT';
    const bw = ctx.measureText(brand).width;
    ctx.fillStyle = palette.gold;
    ctx.fillText(brand, contentX + contentW - bw, y);
  }

  function refreshShareModalUI() {
    const p = shareState.payload;
    if (!p) return;

    const hasZh = Boolean(p.zh);
    const hasMedOrPray = Boolean(p.meditation || p.prayer);
    const hasMemo = Boolean(p.memoDayId && getMemo(p.memoDayId));

    // View mode tabs
    document.querySelectorAll('.share-view-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.shareView === shareState.view);
    });

    $('share-card-preview-box').classList.toggle('hidden', shareState.view !== 'card');
    $('share-theme-bar').classList.toggle('hidden', shareState.view !== 'card');
    $('share-text-preview').classList.toggle('hidden', shareState.view !== 'text');

    // Language & content option visibility
    $('share-lang-group').classList.toggle('hidden', !hasZh);
    $('share-opt-pinyin').classList.toggle('hidden', !hasZh || shareState.lang === 'ko');
    $('share-opt-meditation').classList.toggle('hidden', !hasMedOrPray || shareState.lang === 'zh');
    $('share-opt-memo').classList.toggle('hidden', !hasMemo);

    const anyOptionVisible = hasZh || hasMedOrPray || hasMemo;
    $('share-options-bar').classList.toggle('hidden', !anyOptionVisible);

    document.querySelectorAll('[data-share-lang]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.shareLang === shareState.lang);
    });
    $('share-opt-pinyin').classList.toggle('active', shareState.includePinyin);
    $('share-opt-meditation').classList.toggle('active', shareState.includeMeditation);
    $('share-opt-memo').classList.toggle('active', shareState.includeMemo);

    document.querySelectorAll('[data-card-theme]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.cardTheme === shareState.cardTheme);
    });

    if (!shareState.textDirty) {
      $('share-text-preview').value = composeShareText(p);
    }
    renderShareCardCanvas();
  }

  function openShareModal(payload) {
    if (!payload) return;
    hideSelectionBar();
    shareState.payload = payload;
    shareState.includeMeditation = true;
    shareState.includeMemo = true;
    shareState.textDirty = false;

    $('share-modal').classList.remove('hidden');
    $('share-modal').setAttribute('aria-hidden', 'false');
    refreshShareModalUI();
  }

  function closeShareModal() {
    $('share-modal').classList.add('hidden');
    $('share-modal').setAttribute('aria-hidden', 'true');
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  function getCanvasPngFile() {
    renderShareCardCanvas();
    const canvas = $('share-canvas');
    const dataUrl = canvas.toDataURL('image/png');
    const b64 = dataUrl.split(',')[1];
    const bytes = b64ToBytes(b64);
    const datePart = (shareState.payload?.dateLabel || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, '');
    const fileName = `malssum-qt-${datePart || 'card'}.png`;
    return { file: new File([bytes], fileName, { type: 'image/png' }), dataUrl, fileName };
  }

  function triggerImageDownload(dataUrl, fileName) {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  // ---------- Floating Text Selection Quick-Share ----------
  function hideSelectionBar() {
    activeSelectionText = '';
    const bar = $('selection-bar');
    if (bar) bar.classList.add('hidden');
  }

  function checkTextSelection() {
    if (!currentNoteId || !$('share-modal').classList.contains('hidden')) {
      hideSelectionBar();
      return;
    }
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed) {
      hideSelectionBar();
      return;
    }
    const text = sel.toString().replace(/🔊/g, '').trim();
    if (text.length < 5) {
      hideSelectionBar();
      return;
    }
    const detailEl = $('detail-view');
    const anchor = sel.anchorNode;
    if (detailEl && anchor && !detailEl.contains(anchor)) {
      hideSelectionBar();
      return;
    }
    activeSelectionText = text;
    $('selection-bar').classList.remove('hidden');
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
        : findHeroQT();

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
      // Ignore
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
    if ('speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
      window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices();
    }

    try {
      encryptedBundle = await loadEncryptedBundle();
    } catch {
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

  function rerenderActiveView() {
    if (currentNoteId) {
      const note = appData.notes.find((n) => n.id === currentNoteId);
      if (note) renderDetailTabContent(note);
    } else {
      renderHome($('search-input').value);
    }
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

      const shareBtn = e.target.closest('[data-open-share]');
      if (shareBtn) {
        e.stopPropagation();
        const key = shareBtn.getAttribute('data-open-share');
        const payload = shareRegistry.get(key);
        if (payload) openShareModal(payload);
        return;
      }

      const bmBtn = e.target.closest('[data-toggle-bookmark]');
      if (bmBtn) {
        e.stopPropagation();
        const key = bmBtn.getAttribute('data-toggle-bookmark');
        const payload = shareRegistry.get(key);
        if (payload) {
          toggleBookmark(payload);
          rerenderActiveView();
        }
        return;
      }

      const heroStepBtn = e.target.closest('[data-hero-step]');
      if (heroStepBtn) {
        e.stopPropagation();
        stepHeroDay(parseInt(heroStepBtn.getAttribute('data-hero-step'), 10));
        return;
      }

      const heroTodayBtn = e.target.closest('[data-hero-today]');
      if (heroTodayBtn) {
        e.stopPropagation();
        heroCursor = null;
        renderHome($('search-input').value);
        return;
      }

      const editMemoBtn = e.target.closest('[data-edit-memo]');
      if (editMemoBtn) {
        e.stopPropagation();
        editingMemoDayId = editMemoBtn.getAttribute('data-edit-memo');
        rerenderActiveView();
        const ta = $(`memo-input-${editingMemoDayId}`);
        if (ta) {
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
        return;
      }

      const cancelMemoBtn = e.target.closest('[data-cancel-memo]');
      if (cancelMemoBtn) {
        e.stopPropagation();
        editingMemoDayId = null;
        rerenderActiveView();
        return;
      }

      const saveMemoBtn = e.target.closest('[data-save-memo]');
      if (saveMemoBtn) {
        e.stopPropagation();
        const dayId = saveMemoBtn.getAttribute('data-save-memo');
        const ta = $(`memo-input-${dayId}`);
        setMemo(dayId, ta ? ta.value : '');
        editingMemoDayId = null;
        rerenderActiveView();
        showToast('✓ 한 줄 묵상이 저장되었습니다');
        return;
      }

      const checkBtn = e.target.closest('[data-toggle-check]');
      if (checkBtn) {
        e.stopPropagation();
        const id = checkBtn.getAttribute('data-toggle-check');
        toggleCheck(id);
        rerenderActiveView();
        return;
      }

      const openCard = e.target.closest('[data-open-note]');
      if (openCard) {
        const targetTab = openCard.getAttribute('data-open-tab') || 'qt';
        openNote(openCard.getAttribute('data-open-note'), targetTab);
        return;
      }

      const blurredMeaning = e.target.closest('.meaning-line');
      if (blurredMeaning && !showMeaning) {
        blurredMeaning.classList.toggle('revealed');
      }
    });

    // Home Segmented Tabs
    $('home-tab-notes').addEventListener('click', () => {
      homeTab = 'notes';
      renderHome($('search-input').value);
    });

    $('home-tab-saved').addEventListener('click', () => {
      homeTab = 'saved';
      renderHome($('search-input').value);
    });

    // Text Selection Quick-Share Listeners
    document.addEventListener('selectionchange', () => {
      if (selectionTimer) clearTimeout(selectionTimer);
      selectionTimer = setTimeout(checkTextSelection, 140);
    });

    $('btn-sel-copy').addEventListener('click', async () => {
      if (!activeSelectionText) return;
      const note = appData?.notes?.find((n) => n.id === currentNoteId);
      const cite = note ? `\n— ${note.sermonTitle || note.title} (${note.scripture || note.date})` : '';
      await copyTextToClipboard(`${activeSelectionText}${cite}`);
      if (window.getSelection) window.getSelection().removeAllRanges();
      hideSelectionBar();
      showToast('✓ 선택한 구절이 복사되었습니다');
    });

    $('btn-sel-share').addEventListener('click', () => {
      if (!activeSelectionText) return;
      const note = appData?.notes?.find((n) => n.id === currentNoteId);
      const payload = buildSelectionSharePayload(note, activeSelectionText);
      if (window.getSelection) window.getSelection().removeAllRanges();
      openShareModal(payload);
    });

    // Share Sheet Controls
    $('share-modal-close').addEventListener('click', closeShareModal);
    $('share-modal').addEventListener('click', (e) => {
      if (e.target === $('share-modal')) closeShareModal();
    });

    document.querySelectorAll('.share-view-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        shareState.view = btn.dataset.shareView;
        refreshShareModalUI();
      });
    });

    document.querySelectorAll('[data-share-lang]').forEach((btn) => {
      btn.addEventListener('click', () => {
        shareState.lang = btn.dataset.shareLang;
        shareState.textDirty = false;
        saveSharePrefs();
        refreshShareModalUI();
      });
    });

    $('share-opt-pinyin').addEventListener('click', () => {
      shareState.includePinyin = !shareState.includePinyin;
      shareState.textDirty = false;
      saveSharePrefs();
      refreshShareModalUI();
    });

    $('share-opt-meditation').addEventListener('click', () => {
      shareState.includeMeditation = !shareState.includeMeditation;
      shareState.textDirty = false;
      refreshShareModalUI();
    });

    $('share-opt-memo').addEventListener('click', () => {
      shareState.includeMemo = !shareState.includeMemo;
      shareState.textDirty = false;
      refreshShareModalUI();
    });

    document.querySelectorAll('[data-card-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        shareState.cardTheme = btn.dataset.cardTheme;
        saveSharePrefs();
        refreshShareModalUI();
      });
    });

    $('share-text-preview').addEventListener('input', () => {
      shareState.textDirty = true;
    });

    $('btn-copy-text').addEventListener('click', async () => {
      const text = $('share-text-preview').value.trim();
      if (!text) return;
      await copyTextToClipboard(text);
      showToast('✓ 말씀 텍스트가 복사되었습니다');
    });

    $('btn-share-text').addEventListener('click', async () => {
      const text = $('share-text-preview').value.trim();
      if (!text) return;
      if (navigator.share) {
        try {
          await navigator.share({ text });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      await copyTextToClipboard(text);
      showToast('✓ 클립보드에 복사되었습니다 (붙여넣기로 공유)');
    });

    $('btn-share-image').addEventListener('click', async () => {
      try {
        const { file, dataUrl, fileName } = getCanvasPngFile();
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: shareState.payload?.title || '말씀 · QT 나눔'
          });
          return;
        }
        triggerImageDownload(dataUrl, fileName);
        showToast('✓ 말씀카드 이미지를 저장했습니다');
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        const { dataUrl, fileName } = getCanvasPngFile();
        triggerImageDownload(dataUrl, fileName);
        showToast('✓ 말씀카드 이미지를 저장했습니다');
      }
    });

    $('btn-save-image').addEventListener('click', () => {
      const { dataUrl, fileName } = getCanvasPngFile();
      triggerImageDownload(dataUrl, fileName);
      showToast('✓ 말씀카드 이미지를 저장했습니다');
    });

    // Navigation & Existing Controls
    $('btn-back').addEventListener('click', closeNote);

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentTab = btn.dataset.tab;
        hideSelectionBar();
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
