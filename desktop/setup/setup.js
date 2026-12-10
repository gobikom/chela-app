// Setup window (#227). Plain script, no framework: the bundled page is tiny and its CSP allows
// only same-origin files. Text comes from the fixed tables below; the app sends only fixed keys,
// paths and model ids (rule #21). DOM is built with textContent/createElement only.
(function () {
  'use strict';

  var T = {
    en: {
      'lang.switch': 'ไทย',
      'lang.switch_aria': 'เปลี่ยนเป็นภาษาไทย (Switch to Thai)',
      'starting.title': 'Starting chela…',
      'starting.wait': 'This usually takes a few seconds.',
      'error.title': 'chela-app can’t start',
      'error.sub': 'The reason is below (in English).',
      'setup.title': 'Set up chela-app',
      'setup.sub': 'Three quick choices, then you’re ready. You can change them later.',
      'setup.invalid': 'Your saved settings don’t work any more. Please check them below.',
      'chela.label': 'chela program',
      'chela.searching': 'Looking for chela…',
      'chela.none': 'chela not chosen yet',
      'chela.name': 'chela',
      'chela.choose': 'Choose…',
      'chela.ok': 'Found it, and it works. Is this the right one? If not, choose another.',
      'chela.not_found': 'We couldn’t find chela. Please choose it yourself. It is often in a folder named “bin”.',
      'chela.unsupported': 'This version of chela doesn’t work with chela-app. Update chela, then choose it again.',
      'chela.not_chela': 'This file isn’t the chela program. Please choose another file.',
      'chela.not_runnable': 'This file can’t be run. Please choose another file.',
      'folder.label': 'Work folder',
      'folder.none': 'No folder chosen yet',
      'folder.choose': 'Choose…',
      'folder.help': 'chela can only see and change files inside this folder. Don’t use your whole home folder. You can make a new folder in the window that opens.',
      'folder.home': 'That is your whole home folder. Please choose or make a folder inside it.',
      'folder.invalid': 'This folder can’t be used. Please choose another one.',
      'model.label': 'AI model for new tasks',
      'model.honest': 'chela app can’t check sign-in yet. Your first task will tell you if something is wrong.',
      'model.saved': 'saved',
      'provider.chatgpt': 'ChatGPT subscription',
      'provider.claude': 'Claude subscription (Claude Code)',
      'provider.grok': 'Grok subscription',
      'provider.other': 'Your saved model',
      'save.start': 'Save and start',
      'save.only': 'Save',
      'save.busy': 'Saving…',
      'need.chela': 'Please choose the chela program first.',
      'need.chela_ok': 'This chela can’t be used. Please choose another one first.',
      'need.folder': 'Please choose a work folder first.',
      'err.model_invalid': 'Please choose a model from the list.',
      'err.save_failed': 'The settings couldn’t be saved. Please try again.',
      'err.busy': 'Please wait a moment, then try again.',
      'err.not_allowed': 'Settings can’t be changed from here right now.',
      'err.picker_failed': 'The window for choosing couldn’t open. Please try again.',
      'err.failed': 'Something went wrong. Please try again.',
      'failed.title': 'chela didn’t start',
      'failed.not_ready': 'chela didn’t get ready in time. Close this window and open chela-app again. If it happens again, check the settings.',
      'failed.version': 'This version of chela doesn’t work with chela-app. Update chela, or check the settings to choose another one.',
      'failed.cannot_start': 'chela-app couldn’t run chela. It may have been moved or removed. Please check the settings.',
      'failed.other': 'Something went wrong while starting chela. Close this window and open chela-app again. If it happens again, check the settings.',
      'failed.change': 'Check settings',
      'failed.reopen': 'Closing this window quits chela-app.',
      'saved.title': 'Settings saved',
      'saved.body': 'Close this window, then open chela-app again to use the new settings.',
    },
    th: {
      'lang.switch': 'English',
      'lang.switch_aria': 'Switch to English (เปลี่ยนเป็นภาษาอังกฤษ)',
      'starting.title': 'กำลังเปิด chela…',
      'starting.wait': 'ปกติใช้เวลาไม่กี่วินาที',
      'error.title': 'เปิด chela-app ไม่ได้',
      'error.sub': 'สาเหตุอยู่ด้านล่าง (เป็นภาษาอังกฤษ)',
      'setup.title': 'ตั้งค่า chela-app',
      'setup.sub': 'เลือก 3 อย่าง แล้วเริ่มใช้งานได้เลย เปลี่ยนภายหลังได้',
      'setup.invalid': 'การตั้งค่าที่บันทึกไว้ใช้ไม่ได้แล้ว กรุณาตรวจด้านล่างอีกครั้ง',
      'chela.label': 'โปรแกรม chela',
      'chela.searching': 'กำลังหา chela…',
      'chela.none': 'ยังไม่ได้เลือก chela',
      'chela.name': 'chela',
      'chela.choose': 'เลือกเอง…',
      'chela.ok': 'พบแล้วและใช้งานได้ ใช่ตัวนี้ไหม ถ้าไม่ใช่ กด “เลือกเอง”',
      'chela.not_found': 'หา chela ไม่พบ กรุณาเลือกเอง มักอยู่ในโฟลเดอร์ชื่อ “bin”',
      'chela.unsupported': 'chela รุ่นนี้ใช้กับ chela-app ไม่ได้ กรุณาอัปเดต chela แล้วเลือกใหม่',
      'chela.not_chela': 'ไฟล์นี้ไม่ใช่โปรแกรม chela กรุณาเลือกไฟล์อื่น',
      'chela.not_runnable': 'ไฟล์นี้เปิดใช้งานไม่ได้ กรุณาเลือกไฟล์อื่น',
      'folder.label': 'โฟลเดอร์งาน',
      'folder.none': 'ยังไม่ได้เลือกโฟลเดอร์',
      'folder.choose': 'เลือก…',
      'folder.help': 'chela จะเห็นและแก้ไขได้เฉพาะไฟล์ในโฟลเดอร์นี้ อย่าเลือกทั้งโฟลเดอร์บ้าน (โฮม) สร้างโฟลเดอร์ใหม่ได้ในหน้าต่างที่เปิดขึ้น',
      'folder.home': 'นั่นคือโฟลเดอร์บ้านทั้งหมด กรุณาเลือกหรือสร้างโฟลเดอร์ย่อยข้างใน',
      'folder.invalid': 'ใช้โฟลเดอร์นี้ไม่ได้ กรุณาเลือกโฟลเดอร์อื่น',
      'model.label': 'โมเดล AI สำหรับงานใหม่',
      'model.honest': 'chela app ยังตรวจการเข้าสู่ระบบไม่ได้ ถ้ามีปัญหา งานแรกจะแจ้งให้ทราบ',
      'model.saved': 'ที่บันทึกไว้',
      'provider.chatgpt': 'สมาชิก ChatGPT',
      'provider.claude': 'สมาชิก Claude (Claude Code)',
      'provider.grok': 'สมาชิก Grok',
      'provider.other': 'โมเดลที่บันทึกไว้',
      'save.start': 'บันทึกและเริ่มใช้งาน',
      'save.only': 'บันทึก',
      'save.busy': 'กำลังบันทึก…',
      'need.chela': 'กรุณาเลือกโปรแกรม chela ก่อน',
      'need.chela_ok': 'chela ตัวนี้ใช้ไม่ได้ กรุณาเลือกตัวอื่นก่อน',
      'need.folder': 'กรุณาเลือกโฟลเดอร์งานก่อน',
      'err.model_invalid': 'กรุณาเลือกโมเดลจากรายการ',
      'err.save_failed': 'บันทึกการตั้งค่าไม่สำเร็จ กรุณาลองอีกครั้ง',
      'err.busy': 'กรุณารอสักครู่ แล้วลองอีกครั้ง',
      'err.not_allowed': 'ตอนนี้เปลี่ยนการตั้งค่าจากหน้านี้ไม่ได้',
      'err.picker_failed': 'เปิดหน้าต่างเลือกไม่ได้ กรุณาลองอีกครั้ง',
      'err.failed': 'เกิดข้อผิดพลาด กรุณาลองอีกครั้ง',
      'failed.title': 'chela เริ่มทำงานไม่ได้',
      'failed.not_ready': 'chela ไม่พร้อมทำงานภายในเวลาที่กำหนด ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง ถ้ายังเป็นอยู่ ให้ตรวจการตั้งค่า',
      'failed.version': 'chela รุ่นนี้ใช้กับ chela-app ไม่ได้ กรุณาอัปเดต chela หรือตรวจการตั้งค่าเพื่อเลือกตัวอื่น',
      'failed.cannot_start': 'chela-app เปิด chela ไม่ได้ อาจถูกย้ายหรือลบไปแล้ว กรุณาตรวจการตั้งค่า',
      'failed.other': 'เกิดข้อผิดพลาดระหว่างเปิด chela ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง ถ้ายังเป็นอยู่ ให้ตรวจการตั้งค่า',
      'failed.change': 'ตรวจการตั้งค่า',
      'failed.reopen': 'การปิดหน้าต่างนี้จะปิด chela-app',
      'saved.title': 'บันทึกการตั้งค่าแล้ว',
      'saved.body': 'ปิดหน้าต่างนี้ แล้วเปิด chela-app อีกครั้งเพื่อใช้การตั้งค่าใหม่',
    },
  };

  var CHELA_STATUS = ['ok', 'unsupported', 'not_chela', 'not_runnable', 'not_found'];
  var FAILURES = ['not_ready', 'version', 'cannot_start', 'other'];

  var S = {
    lang: /^th\b/i.test(navigator.language || '') ? 'th' : 'en',
    langChosen: false,
    status: null,
    formReady: false,
    editing: false,
    saved: false,
    saving: false,
    view: null,
    chela: { searching: false, path: null, status: null },
    folder: null,
    folderError: null,
    models: [],
    savedModel: null,
    model: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function t(key) {
    var table = T[S.lang] || T.en;
    return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : T.en[key] || '';
  }

  function invoke(cmd, args) {
    var internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== 'function') {
      return Promise.reject('not_allowed');
    }
    return internals.invoke(cmd, args || {});
  }

  /** A fixed error key from a rejected command; anything else is `failed`. */
  function errKey(e) {
    return typeof e === 'string' && /^[a-z_]{1,32}$/.test(e) ? e : 'failed';
  }

  function errText(key) {
    return t('err.' + key) || t('err.failed');
  }

  function basename(path) {
    var parts = String(path).split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : String(path);
  }

  function provider(id) {
    if (id.indexOf('chatgpt-codex/') === 0) return t('provider.chatgpt');
    if (id.indexOf('agent/') === 0) return t('provider.claude');
    if (id.indexOf('grok-sub/') === 0) return t('provider.grok');
    return t('provider.other');
  }

  function setText(id, text) {
    var el = $(id);
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setMsg(id, text, tone) {
    var el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'vmsg' + (tone ? ' ' + tone : '');
  }

  function statusText() {
    var s = $('status');
    return s ? (s.textContent || '').trim() : '';
  }

  function currentView() {
    if (S.saved) return 'saved';
    var st = S.status;
    if (st && st.mode === 'setup') return 'setup';
    if (st && st.mode === 'failed') return S.editing && st.editable ? 'setup' : 'failed';
    return statusText() ? 'error' : 'starting';
  }

  function findChela() {
    S.chela = { searching: true, path: null, status: null };
    render();
    invoke('setup_find_chela').then(
      function (found) {
        S.chela = { searching: false, path: found.path || null, status: found.status };
        render();
      },
      function () {
        S.chela = { searching: false, path: null, status: 'not_found' };
        render();
      },
    );
  }

  function initForm(st) {
    S.formReady = true;
    S.models = Array.isArray(st.models) ? st.models.slice() : [];
    S.savedModel = st.model || null;
    S.model = S.savedModel && S.models.indexOf(S.savedModel) >= 0 ? S.savedModel : S.models[0] || null;
    S.folder = st.working_directory || null;
    findChela();
  }

  function refresh() {
    return invoke('setup_status').then(
      function (st) {
        S.status = st;
        if (!S.langChosen && (st.language === 'en' || st.language === 'th')) S.lang = st.language;
        var formNeeded = st.mode === 'setup' || (st.mode === 'failed' && st.editable);
        if (formNeeded && !S.formReady) initForm(st);
        render();
      },
      function () {
        render();
      },
    );
  }

  var modelsKey = null;

  function renderModels() {
    var select = $('model');
    // Rebuilt only when something shown changes, so an open list is not reset under the person.
    var key = [S.lang, S.savedModel, S.model].concat(S.models).join('\n');
    if (key === modelsKey) return;
    modelsKey = key;
    while (select.firstChild) select.removeChild(select.firstChild);
    S.models.forEach(function (id) {
      var opt = document.createElement('option');
      opt.value = id;
      var label = provider(id) + ' · ' + id;
      if (id === S.savedModel) label += ' (' + t('model.saved') + ')';
      opt.textContent = label;
      opt.selected = id === S.model;
      select.appendChild(opt);
    });
  }

  function renderForm() {
    var st = S.status || {};
    $('setup-invalid').hidden = st.need !== 'invalid';
    setText('setup-invalid', t('setup.invalid'));
    setText('chela-label', t('chela.label'));
    var c = S.chela;
    if (c.searching) {
      setText('chela-name', t('chela.searching'));
      setText('chela-path', '');
      setMsg('chela-msg', '');
    } else {
      setText('chela-name', c.path ? t('chela.name') : t('chela.none'));
      setText('chela-path', c.path || '');
      var known = CHELA_STATUS.indexOf(c.status) >= 0;
      if (!known) setMsg('chela-msg', '');
      else setMsg('chela-msg', t('chela.' + c.status), c.status === 'ok' ? 'ok' : 'bad');
    }
    setText('chela-pick', t('chela.choose'));
    // The name starts with the visible text (WCAG 2.5.3), then says what is chosen.
    $('chela-pick').setAttribute('aria-label', t('chela.choose') + ' ' + t('chela.label'));
    $('chela-pick').removeAttribute('aria-describedby');

    setText('folder-label', t('folder.label'));
    setText('folder-name', S.folder ? basename(S.folder) : t('folder.none'));
    setText('folder-path', S.folder || '');
    setText('folder-pick', t('folder.choose'));
    $('folder-pick').setAttribute('aria-label', t('folder.choose') + ' ' + t('folder.label'));
    $('folder-pick').removeAttribute('aria-describedby');
    setText('folder-help', t('folder.help'));
    setMsg('folder-msg', S.folderError ? t('folder.' + S.folderError) : '', 'bad');

    setText('model-label', t('model.label'));
    setText('model-honest', t('model.honest'));
    renderModels();

    var save = $('save');
    var fromFailed = st.mode === 'failed';
    setText('save', S.saving ? t('save.busy') : fromFailed ? t('save.only') : t('save.start'));
    if (S.saving) save.setAttribute('aria-disabled', 'true');
    else save.removeAttribute('aria-disabled');
  }

  function render() {
    var view = currentView();
    var html = document.documentElement;
    html.lang = S.lang;
    setText('lang', t('lang.switch'));
    $('lang').setAttribute('lang', S.lang === 'en' ? 'th' : 'en');
    $('lang').setAttribute('aria-label', t('lang.switch_aria'));
    ['starting', 'error', 'setup', 'failed', 'saved'].forEach(function (v) {
      $('view-' + v).hidden = v !== view;
    });
    var title = '';
    var sub = '';
    if (view === 'starting') {
      title = t('starting.title');
      setText('starting-text', t('starting.wait'));
    } else if (view === 'error') {
      title = t('error.title');
      sub = t('error.sub');
    } else if (view === 'setup') {
      title = t('setup.title');
      sub = t('setup.sub');
      renderForm();
    } else if (view === 'failed') {
      var failure = FAILURES.indexOf(S.status.failure) >= 0 ? S.status.failure : 'other';
      title = t('failed.title');
      setText('failed-text', t('failed.' + failure));
      $('failed-change').hidden = !S.status.editable;
      setText('failed-change', t('failed.change'));
      setText('failed-reopen', t('failed.reopen'));
    } else {
      title = t('saved.title');
      setText('saved-text', t('saved.body'));
    }
    setText('title', title);
    setText('subtitle', sub);
    var changed = S.view !== null && S.view !== view;
    S.view = view;
    return changed;
  }

  /** After a change the person caused: move focus to the new view's heading. */
  function focusTitle() {
    var h = $('title');
    h.setAttribute('tabindex', '-1');
    h.focus();
  }

  function pickChela() {
    invoke('setup_pick_chela').then(
      function (found) {
        if (found) S.chela = { searching: false, path: found.path || null, status: found.status };
        setMsg('save-msg', '');
        render();
      },
      function (e) {
        setMsg('chela-msg', errText(errKey(e)), 'bad');
      },
    );
  }

  function pickFolder() {
    invoke('setup_pick_folder').then(
      function (path) {
        if (path) {
          S.folder = path;
          S.folderError = null;
        }
        setMsg('save-msg', '');
        render();
      },
      function (e) {
        setMsg('folder-msg', errText(errKey(e)), 'bad');
      },
    );
  }

  function save(ev) {
    if (ev) ev.preventDefault();
    if (S.saving) return;
    if (!S.chela.path) {
      setMsg('save-msg', t('need.chela'), 'bad');
      $('chela-pick').focus();
      return;
    }
    if (S.chela.status !== 'ok') {
      setMsg('save-msg', t('need.chela_ok'), 'bad');
      $('chela-pick').focus();
      return;
    }
    if (!S.folder) {
      setMsg('save-msg', t('need.folder'), 'bad');
      $('folder-pick').focus();
      return;
    }
    S.saving = true;
    S.folderError = null;
    setMsg('save-msg', '');
    render();
    var request = { executable: S.chela.path, working_directory: S.folder, model: S.model || '' };
    invoke('setup_save', { request: request }).then(
      function (next) {
        S.saving = false;
        if (next === 'reopen') {
          S.saved = true;
        } else {
          // The app starts now: the old launch error no longer applies.
          var s = $('status');
          if (s) s.textContent = '';
          S.status = Object.assign({}, S.status, { mode: 'starting' });
        }
        render();
        focusTitle();
      },
      function (e) {
        S.saving = false;
        var key = errKey(e);
        if (key === 'folder_home' || key === 'folder_invalid') {
          S.folderError = key.slice('folder_'.length);
          render();
          $('folder-pick').focus();
        } else if (key.indexOf('chela_') === 0) {
          S.chela = { searching: false, path: S.chela.path, status: key.slice('chela_'.length) };
          render();
          $('chela-pick').focus();
        } else {
          render();
          setMsg('save-msg', errText(key), 'bad');
        }
      },
    );
  }

  function init() {
    $('lang').addEventListener('click', function () {
      S.lang = S.lang === 'en' ? 'th' : 'en';
      S.langChosen = true;
      render();
    });
    $('chela-pick').addEventListener('click', pickChela);
    $('folder-pick').addEventListener('click', pickFolder);
    $('model').addEventListener('change', function (ev) {
      S.model = ev.target.value;
    });
    $('view-setup').addEventListener('submit', save);
    $('failed-change').addEventListener('click', function () {
      S.editing = true;
      render();
      focusTitle();
    });
    var status = $('status');
    if (status && typeof MutationObserver === 'function') {
      new MutationObserver(function () {
        render();
      }).observe(status, { childList: true, characterData: true, subtree: true });
    }
    window.chelaSetupRefresh = refresh;
    render();
    refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
