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
      'error.sub': 'Here is what went wrong, and what to do.',
      'code.settings_missing': 'chela-app has no settings yet.',
      'code.settings_partial': 'The settings given to chela-app are incomplete. Set all three, or none.',
      'code.config_dir': 'chela-app can’t find its settings folder on this computer.',
      'code.settings_invalid': 'The saved settings can’t be used.',
      'code.ui_missing': 'Part of chela-app is missing. Please install the app again, then open it.',
      'code.readiness_timeout': 'chela didn’t get ready in time. Close this window and open chela-app again.',
      'code.chela_version': 'This version of chela doesn’t work with chela-app. Please update chela.',
      'code.chela_cannot_start': 'chela-app couldn’t run chela. It may have been moved or removed.',
      'code.approval_refused': 'chela can’t ask for your approval on this computer.',
      'code.sandbox_refused': 'This chela can’t keep its work inside the folder. Please update chela.',
      'code.chela_ended': 'chela stopped while starting. Close this window and open chela-app again.',
      'code.app_init': 'chela-app couldn’t prepare itself to start. Close this window and open it again.',
      'code.chat_failed': 'chela-app couldn’t open its main window. Close this window and open it again.',
      'code.chela_failed': 'Something went wrong while starting chela. Close this window and open chela-app again.',
      'code.app_failed': 'Something went wrong while starting. Close this window and open chela-app again.',
      'code.stop_unconfirmed': 'chela may still be running. If your computer seems slow, restart it.',
      'code.folder_refused': 'The work folder in the settings can’t be used. It is your home folder, a folder that holds it, or a system folder. Please choose a project folder.',
      'code.folder_shared': 'The work folder in the settings can’t be used: other people who use this computer could change it or a folder above it. Please choose a folder only you can change, such as one inside your home folder.',
      'folder.suggest': 'Use a folder named “chela” in your home folder',
      'folder.new': 'This folder doesn’t exist yet. It will be made when you save.',
      'err.not_offered': 'Please choose it again with the Choose… button.',
      'setup.title': 'Set up chela-app',
      'setup.sub': 'Three quick choices, then you’re ready. You can change them later.',
      'setup.invalid': 'Your saved settings don’t work any more. Please check them below.',
      'chela.label': 'chela program',
      'chela.searching': 'Looking for chela…',
      'chela.none': 'chela not chosen yet',
      'chela.name': 'chela',
      'chela.choose': 'Choose…',
      'chela.hidden_hint_mac': 'chela is often in a hidden folder (its name starts with a dot). In the file window, press ⌘⇧. (Command-Shift-Period) to show hidden folders.',
      'chela.hidden_hint_linux': 'chela is often in a hidden folder (its name starts with a dot). In the file window, press Ctrl+H to show hidden folders.',
      'chela.ok': 'Found it, and it works. Is this the right one? If not, choose another.',
      'chela.not_found': 'We couldn’t find chela. Please choose it yourself. It is often in a folder named “bin”.',
      'chela.unsupported': 'This version of chela doesn’t work with chela-app. Update chela, then choose it again.',
      'chela.not_chela': 'This file isn’t the chela program. Please choose another file.',
      'chela.not_runnable': 'This file can’t be run. Please choose another file.',
      'folder.label': 'Work folder',
      'folder.none': 'No folder chosen yet',
      'folder.choose': 'Choose…',
      'folder.help_open': 'chela starts its work in this folder. Don’t use your whole home folder. You can make a new folder in the window that opens.',
      'folder.help': 'chela can create, edit and move files only in this folder. Don’t use your whole home folder. You can make a new folder in the window that opens.',
      'folder.home': 'That is your whole home folder. Please choose or make a folder inside it.',
      'folder.invalid': 'This folder can’t be used. Please choose another one.',
      'folder.root': 'That is the top folder of the whole computer. Please choose a project folder.',
      'folder.not_project': 'This folder holds your home folder or system files. Please choose a project folder, or make one inside your home folder.',
      'folder.shared': 'Other people who use this computer could change this folder or a folder above it. Please choose a folder only you can change, such as one inside your home folder.',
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
      'picker.wait': 'Please wait a moment, then choose again.',
      'err.failed': 'Something went wrong. Please try again.',
      'failed.title': 'chela didn’t start',
      'failed.not_ready': 'chela didn’t get ready in time. Close this window and open chela-app again. If it happens again, check the settings.',
      'failed.version': 'This version of chela doesn’t work with chela-app. Update chela, or check the settings to choose another one.',
      'failed.cannot_start': 'chela-app couldn’t run chela. It may have been moved or removed. Please check the settings.',
      'failed.folder': 'The work folder in the settings can’t be used: it is your home folder, a folder that holds it, or a system folder. Check the settings to choose a project folder.',
      'failed.folder_shared': 'The work folder in the settings can’t be used: other people who use this computer could change it or a folder above it. Check the settings to choose a folder only you can change, such as one inside your home folder.',
      'failed.sandbox': 'This chela is too old to keep its work inside your work folder, so chela-app didn’t start it. Update chela, or check the settings to choose a newer one.',
      'failed.approval': 'chela can’t ask for your approval on this computer, so chela-app didn’t start it. This is a security setting of the computer, not of chela-app. Ask whoever looks after this computer for help.',
      'failed.other': 'Something went wrong while starting chela. Close this window and open chela-app again. If it happens again, check the settings.',
      'failed.sign_in': 'chela couldn’t sign in to your AI service, so it didn’t start.',
      'code.sign_in_required': 'chela couldn’t sign in to your AI service, so it didn’t start. Sign in again or check its API key, then open chela-app again.',
      'signin.title': 'Sign in to your AI service',
      'signin.pick': 'Sign in again with the option for the AI service you use:',
      'signin.device': 'Run the command in Terminal. It shows a link and a code: open the link in your browser and enter the code.',
      'signin.if_chatgpt': 'If you use ChatGPT:',
      'signin.if_grok': 'If you use Grok:',
      'signin.grok_unconfirmed': 'chela-app couldn’t confirm that this version of chela supports signing in to Grok. Update chela, then sign in.',
      'signin.if_subscription': 'If you use ChatGPT or Grok:',
      'signin.no_path': 'chela-app can show the sign-in command only when chela is set by its full path. Check the settings to choose chela, then sign in.',
      'signin.if_key': 'If you use an API key or another service:',
      'signin.key': 'Check the key set up for chela, or check the settings to choose another model.',
      'signin.reopen': 'When you’ve signed in, close this window and open chela-app again.',
      'signin.copy': 'Copy',
      'signin.copied': 'Copied',
      'signin.copy_failed': 'Couldn’t copy. Select the command and copy it yourself.',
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
      'error.sub': 'สิ่งที่เกิดขึ้นและสิ่งที่ควรทำ',
      'code.settings_missing': 'chela-app ยังไม่มีการตั้งค่า',
      'code.settings_partial': 'การตั้งค่าที่ส่งให้ chela-app ไม่ครบ ต้องตั้งให้ครบทั้ง 3 ค่า หรือไม่ตั้งเลย',
      'code.config_dir': 'chela-app หาโฟลเดอร์การตั้งค่าในเครื่องนี้ไม่พบ',
      'code.settings_invalid': 'การตั้งค่าที่บันทึกไว้ใช้ไม่ได้',
      'code.ui_missing': 'ส่วนหนึ่งของ chela-app หายไป กรุณาติดตั้งแอปใหม่ แล้วเปิดอีกครั้ง',
      'code.readiness_timeout': 'chela ไม่พร้อมทำงานภายในเวลาที่กำหนด ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง',
      'code.chela_version': 'chela รุ่นนี้ใช้กับ chela-app ไม่ได้ กรุณาอัปเดต chela',
      'code.chela_cannot_start': 'chela-app เปิด chela ไม่ได้ อาจถูกย้ายหรือลบไปแล้ว',
      'code.approval_refused': 'chela ขออนุญาตจากคุณในเครื่องนี้ไม่ได้',
      'code.sandbox_refused': 'chela ตัวนี้จำกัดงานให้อยู่ในโฟลเดอร์ไม่ได้ กรุณาอัปเดต chela',
      'code.chela_ended': 'chela หยุดทำงานระหว่างเริ่ม ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง',
      'code.app_init': 'chela-app เตรียมตัวเริ่มทำงานไม่สำเร็จ ปิดหน้าต่างนี้แล้วเปิดอีกครั้ง',
      'code.chat_failed': 'chela-app เปิดหน้าต่างหลักไม่ได้ ปิดหน้าต่างนี้แล้วเปิดอีกครั้ง',
      'code.chela_failed': 'เกิดข้อผิดพลาดระหว่างเปิด chela ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง',
      'code.app_failed': 'เกิดข้อผิดพลาดระหว่างเริ่มทำงาน ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง',
      'code.stop_unconfirmed': 'chela อาจยังทำงานอยู่ ถ้าเครื่องช้าผิดปกติ ให้รีสตาร์ทเครื่อง',
      'code.folder_refused': 'โฟลเดอร์งานในการตั้งค่าใช้ไม่ได้ เพราะเป็นโฟลเดอร์บ้าน โฟลเดอร์ที่มีโฟลเดอร์บ้านอยู่ข้างใน หรือโฟลเดอร์ระบบ กรุณาเลือกโฟลเดอร์โปรเจกต์',
      'code.folder_shared': 'โฟลเดอร์งานในการตั้งค่าใช้ไม่ได้ เพราะผู้ใช้คนอื่นในเครื่องนี้แก้ไขโฟลเดอร์นี้หรือโฟลเดอร์ที่อยู่เหนือขึ้นไปได้ กรุณาเลือกโฟลเดอร์ที่มีแค่คุณแก้ไขได้ เช่น โฟลเดอร์ในโฟลเดอร์บ้าน',
      'folder.suggest': 'ใช้โฟลเดอร์ชื่อ “chela” ในโฟลเดอร์บ้าน',
      'folder.new': 'ยังไม่มีโฟลเดอร์นี้ ระบบจะสร้างให้เมื่อกดบันทึก',
      'err.not_offered': 'กรุณาเลือกใหม่อีกครั้งด้วยปุ่ม “เลือก…”',
      'setup.title': 'ตั้งค่า chela-app',
      'setup.sub': 'เลือก 3 อย่าง แล้วเริ่มใช้งานได้เลย เปลี่ยนภายหลังได้',
      'setup.invalid': 'การตั้งค่าที่บันทึกไว้ใช้ไม่ได้แล้ว กรุณาตรวจด้านล่างอีกครั้ง',
      'chela.label': 'โปรแกรม chela',
      'chela.searching': 'กำลังหา chela…',
      'chela.none': 'ยังไม่ได้เลือก chela',
      'chela.name': 'chela',
      'chela.choose': 'เลือกเอง…',
      'chela.hidden_hint_mac': 'chela มักอยู่ในโฟลเดอร์ที่ซ่อนอยู่ (ชื่อขึ้นต้นด้วยจุด) ในหน้าต่างเลือกไฟล์ กด ⌘⇧. (Command-Shift-จุด) เพื่อแสดงโฟลเดอร์ที่ซ่อนอยู่',
      'chela.hidden_hint_linux': 'chela มักอยู่ในโฟลเดอร์ที่ซ่อนอยู่ (ชื่อขึ้นต้นด้วยจุด) ในหน้าต่างเลือกไฟล์ กด Ctrl+H เพื่อแสดงโฟลเดอร์ที่ซ่อนอยู่',
      'chela.ok': 'พบแล้วและใช้งานได้ ใช่ตัวนี้ไหม ถ้าไม่ใช่ กด “เลือกเอง”',
      'chela.not_found': 'หา chela ไม่พบ กรุณาเลือกเอง มักอยู่ในโฟลเดอร์ชื่อ “bin”',
      'chela.unsupported': 'chela รุ่นนี้ใช้กับ chela-app ไม่ได้ กรุณาอัปเดต chela แล้วเลือกใหม่',
      'chela.not_chela': 'ไฟล์นี้ไม่ใช่โปรแกรม chela กรุณาเลือกไฟล์อื่น',
      'chela.not_runnable': 'ไฟล์นี้เปิดใช้งานไม่ได้ กรุณาเลือกไฟล์อื่น',
      'folder.label': 'โฟลเดอร์งาน',
      'folder.none': 'ยังไม่ได้เลือกโฟลเดอร์',
      'folder.choose': 'เลือก…',
      'folder.help_open': 'chela เริ่มทำงานในโฟลเดอร์นี้ อย่าเลือกทั้งโฟลเดอร์บ้าน (โฮม) สร้างโฟลเดอร์ใหม่ได้ในหน้าต่างที่เปิดขึ้น',
      'folder.help': 'chela สร้าง แก้ไข และย้ายไฟล์ได้เฉพาะในโฟลเดอร์นี้ อย่าเลือกทั้งโฟลเดอร์บ้าน (โฮม) สร้างโฟลเดอร์ใหม่ได้ในหน้าต่างที่เปิดขึ้น',
      'folder.home': 'นั่นคือโฟลเดอร์บ้านทั้งหมด กรุณาเลือกหรือสร้างโฟลเดอร์ย่อยข้างใน',
      'folder.invalid': 'ใช้โฟลเดอร์นี้ไม่ได้ กรุณาเลือกโฟลเดอร์อื่น',
      'folder.root': 'นั่นคือโฟลเดอร์บนสุดของทั้งเครื่อง กรุณาเลือกโฟลเดอร์โปรเจกต์',
      'folder.not_project': 'โฟลเดอร์นี้มีโฟลเดอร์บ้านหรือไฟล์ระบบอยู่ กรุณาเลือกโฟลเดอร์โปรเจกต์ หรือสร้างโฟลเดอร์ใหม่ในโฟลเดอร์บ้าน',
      'folder.shared': 'ผู้ใช้คนอื่นในเครื่องนี้แก้ไขโฟลเดอร์นี้หรือโฟลเดอร์ที่อยู่เหนือขึ้นไปได้ กรุณาเลือกโฟลเดอร์ที่มีแค่คุณแก้ไขได้ เช่น โฟลเดอร์ในโฟลเดอร์บ้าน',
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
      'picker.wait': 'กรุณารอสักครู่ แล้วเลือกอีกครั้ง',
      'err.failed': 'เกิดข้อผิดพลาด กรุณาลองอีกครั้ง',
      'failed.title': 'chela เริ่มทำงานไม่ได้',
      'failed.not_ready': 'chela ไม่พร้อมทำงานภายในเวลาที่กำหนด ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง ถ้ายังเป็นอยู่ ให้ตรวจการตั้งค่า',
      'failed.version': 'chela รุ่นนี้ใช้กับ chela-app ไม่ได้ กรุณาอัปเดต chela หรือตรวจการตั้งค่าเพื่อเลือกตัวอื่น',
      'failed.cannot_start': 'chela-app เปิด chela ไม่ได้ อาจถูกย้ายหรือลบไปแล้ว กรุณาตรวจการตั้งค่า',
      'failed.folder': 'โฟลเดอร์งานในการตั้งค่าใช้ไม่ได้ เพราะเป็นโฟลเดอร์บ้าน โฟลเดอร์ที่มีโฟลเดอร์บ้านอยู่ข้างใน หรือโฟลเดอร์ระบบ กรุณาตรวจการตั้งค่าเพื่อเลือกโฟลเดอร์โปรเจกต์',
      'failed.folder_shared': 'โฟลเดอร์งานในการตั้งค่าใช้ไม่ได้ เพราะผู้ใช้คนอื่นในเครื่องนี้แก้ไขโฟลเดอร์นี้หรือโฟลเดอร์ที่อยู่เหนือขึ้นไปได้ กรุณาตรวจการตั้งค่าเพื่อเลือกโฟลเดอร์ที่มีแค่คุณแก้ไขได้ เช่น โฟลเดอร์ในโฟลเดอร์บ้าน',
      'failed.sandbox': 'chela ตัวนี้เก่าเกินไป จำกัดงานให้อยู่ในโฟลเดอร์งานไม่ได้ chela-app จึงไม่เปิดใช้ กรุณาอัปเดต chela หรือตรวจการตั้งค่าเพื่อเลือกตัวที่ใหม่กว่า',
      'failed.approval': 'chela ขออนุญาตจากคุณในเครื่องนี้ไม่ได้ chela-app จึงไม่เปิดใช้ นี่เป็นการตั้งค่าความปลอดภัยของเครื่อง ไม่ใช่ของ chela-app กรุณาขอความช่วยเหลือจากผู้ดูแลเครื่องนี้',
      'failed.other': 'เกิดข้อผิดพลาดระหว่างเปิด chela ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง ถ้ายังเป็นอยู่ ให้ตรวจการตั้งค่า',
      'failed.sign_in': 'chela เข้าสู่ระบบบริการ AI ของคุณไม่ได้ จึงเริ่มทำงานไม่ได้',
      'code.sign_in_required': 'chela เข้าสู่ระบบบริการ AI ของคุณไม่ได้ จึงเริ่มทำงานไม่ได้ เข้าสู่ระบบใหม่หรือตรวจคีย์ API แล้วเปิด chela-app อีกครั้ง',
      'signin.title': 'เข้าสู่ระบบบริการ AI',
      'signin.pick': 'เข้าสู่ระบบอีกครั้งตามบริการ AI ที่คุณใช้:',
      'signin.device': 'พิมพ์คำสั่งในแอป Terminal ระบบจะแสดงลิงก์และรหัส ให้เปิดลิงก์ในเบราว์เซอร์แล้วกรอกรหัส',
      'signin.if_chatgpt': 'ถ้าใช้ ChatGPT:',
      'signin.if_grok': 'ถ้าใช้ Grok:',
      'signin.grok_unconfirmed': 'chela-app ยืนยันไม่ได้ว่า chela รุ่นนี้รองรับการเข้าสู่ระบบ Grok กรุณาอัปเดต chela แล้วเข้าสู่ระบบ',
      'signin.if_subscription': 'ถ้าใช้ ChatGPT หรือ Grok:',
      'signin.no_path': 'chela-app แสดงคำสั่งเข้าสู่ระบบได้เฉพาะเมื่อตั้ง chela ด้วยที่อยู่เต็ม กรุณาตรวจการตั้งค่าเพื่อเลือก chela แล้วเข้าสู่ระบบ',
      'signin.if_key': 'ถ้าใช้คีย์ API หรือบริการอื่น:',
      'signin.key': 'ตรวจคีย์ที่ตั้งไว้ให้ chela หรือตรวจการตั้งค่าเพื่อเลือกโมเดลอื่น',
      'signin.reopen': 'เมื่อเข้าสู่ระบบเสร็จแล้ว ปิดหน้าต่างนี้แล้วเปิด chela-app อีกครั้ง',
      'signin.copy': 'คัดลอก',
      'signin.copied': 'คัดลอกแล้ว',
      'signin.copy_failed': 'คัดลอกไม่ได้ กรุณาเลือกคำสั่งแล้วคัดลอกเอง',
      'failed.change': 'ตรวจการตั้งค่า',
      'failed.reopen': 'การปิดหน้าต่างนี้จะปิด chela-app',
      'saved.title': 'บันทึกการตั้งค่าแล้ว',
      'saved.body': 'ปิดหน้าต่างนี้ แล้วเปิด chela-app อีกครั้งเพื่อใช้การตั้งค่าใหม่',
    },
  };

  var CHELA_STATUS = ['ok', 'unsupported', 'not_chela', 'not_runnable', 'not_found'];
  var FAILURES = ['not_ready', 'version', 'cannot_start', 'folder', 'folder_shared', 'sandbox', 'approval', 'sign_in', 'other'];
  var FOLDER_ERRORS = ['home', 'root', 'not_project', 'shared', 'invalid'];
  var CODES = [
    'settings_missing', 'settings_partial', 'config_dir', 'settings_invalid', 'ui_missing',
    'readiness_timeout', 'chela_version', 'chela_cannot_start', 'approval_refused',
    'sandbox_refused', 'chela_ended', 'app_init', 'chat_failed', 'chela_failed', 'app_failed',
    'folder_refused', 'folder_shared', 'sign_in_required',
  ];
  var COPIED_MS = 2000;
  var ERRORS = ['model_invalid', 'save_failed', 'busy', 'not_allowed', 'picker_failed', 'not_offered', 'failed'];

  // The page shows exactly one view, derived in `render` from the backend's state (`S.status`,
  // `S.code`) and two local facts (the person opened the form from a failure; a save is in
  // flight). Every element's visibility and disabled state comes from it.
  //   form      the settings form, controls enabled unless a request is in flight
  //   saving    the form, every control disabled, the save request in flight
  //   starting  the app is starting chela
  //   failed    chela-app could not start: the app's failure (with "Check settings" when the
  //             form can help) or, without one, the fixed text of its delivered code
  //   saved     the settings were saved; the person reopens the app
  //
  // Ordering: the backend owns one version that goes up on every setup change. Every status,
  // save reply and push carries it; the page applies only what is newer than what it has.

  var S = {
    view: 'starting',
    lang: /^th\b/i.test(navigator.language || '') ? 'th' : 'en',
    langChosen: false,
    // The backend's last applied status and its version.
    status: null,
    version: -1,
    // The app's fixed code (from that status or a newer push) and its version.
    code: null,
    codeVersion: -1,
    // The person opened the form from the failure of this backend session ("Check settings").
    editing: false,
    editingSession: null,
    formReady: false,
    // The one user action the page may have in flight (discovery, a picker, a save): `{ id,
    // save }` or null. While it is set, every control that would start another is disabled and
    // its handler returns early.
    busy: null,
    busyId: 0,
    // When each picker may open again (#242): its own cooldown after its dialog returned
    // (`picker::COOLDOWN`). Until then its button is disabled with the fixed `picker.wait` reason.
    coolUntil: { chela: 0, folder: 0 },
    // What was last announced (a view and its failure), so a change is announced once.
    announced: null,
    // A sign-in command copy: `{ which: 'codex'|'grok', state: null|'copied'|'failed', id }` or null.
    copy: null,
    chela: { searching: false, path: null, status: null },
    folder: null,
    // Fixed keys only; the text is looked up at render time, so a language switch re-renders it.
    folderError: null,
    chelaError: null,
    saveError: null,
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

  /** A known fixed error key from a rejected command; anything else is `failed`. */
  function errKey(e) {
    return typeof e === 'string' && ERRORS.indexOf(e) >= 0 ? e : 'failed';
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
    if (el.textContent !== (text || '')) el.textContent = text || '';
    var cls = 'vmsg' + (tone ? ' ' + tone : '');
    if (el.className !== cls) el.className = cls;
  }

  function setDisabled(id, off) {
    var el = $(id);
    if (off) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
  }

  /** The current fixed code (`failed:<reason>[+stop_unconfirmed]`), parsed, or null. */
  function statusCode() {
    var code = S.code;
    if (typeof code !== 'string' || !/^failed:[a-z_]+(\+stop_unconfirmed)?$/.test(code)) return null;
    var reason = code.slice('failed:'.length).replace('+stop_unconfirmed', '');
    return {
      reason: CODES.indexOf(reason) >= 0 ? reason : 'app_failed',
      stop: code.indexOf('+stop_unconfirmed') > 0,
    };
  }

  /** The heading of the app's failure: a sign-in has its own. */
  function failedTitle(failure) {
    return failure === 'sign_in' ? t('signin.title') : t('failed.title');
  }

  /** The heading of a code-only error: a sign-in has its own. */
  function errorTitle(reason) {
    return reason === 'sign_in_required' ? t('signin.title') : t('error.title');
  }

  /** The form came from the app's failure view (saving then asks to reopen). */
  function fromFailure() {
    return !!S.status && S.status.mode === 'failed';
  }

  /** The view for the current state (see the list at the top). */
  function viewFor() {
    var st = S.status;
    var mode = st ? st.mode : 'starting';
    if (mode === 'saved') return 'saved';
    var inForm = mode === 'setup' || (mode === 'failed' && st.editable === true && S.editing);
    if (inForm) return S.busy && S.busy.save ? 'saving' : 'form';
    if (mode === 'failed') return 'failed';
    return statusCode() ? 'failed' : 'starting';
  }

  /** Save is possible only in `form`, with no request in flight. */
  function canSave() {
    return S.view === 'form' && !S.busy;
  }

  /**
   * Starts a user action's request in the page's single slot, or does nothing (returns false)
   * when one is already in flight. `done(ok, value)` runs when it replies; the slot is freed
   * first, then the page re-renders.
   */
  function request(cmd, args, done, save) {
    if (S.busy) return false;
    var id = ++S.busyId;
    S.busy = { id: id, save: !!save };
    render();
    function reply(ok, value) {
      if (!S.busy || S.busy.id !== id) return;
      S.busy = null;
      done(ok, value);
      render();
    }
    invoke(cmd, args).then(
      function (value) {
        reply(true, value);
      },
      function (e) {
        reply(false, e);
      },
    );
    return true;
  }

  // ---- the backend's state, ordered by its version ----

  /**
   * A full status from the backend (a pull, or the state a save left). Applied only if its
   * version is newer than the last status applied and not older than the last code pushed (a
   * status of the same version as a push already includes that code). Returns whether applied.
   */
  function applyStatus(st) {
    if (!st || typeof st.version !== 'number') return false;
    if (!(st.version > S.version && st.version >= S.codeVersion)) return false;
    S.version = st.version;
    S.status = st;
    S.code = typeof st.code === 'string' ? st.code : null;
    S.codeVersion = st.version;
    if (st.session !== S.editingSession) S.editing = false;
    if (!S.langChosen && (st.language === 'en' || st.language === 'th')) S.lang = st.language;
    var formNeeded = st.mode === 'setup' || (st.mode === 'failed' && st.editable);
    if (formNeeded && !S.formReady) initForm(st);
    return true;
  }

  /**
   * After a change the app caused (not the person): a new failure, or the form the app reopened,
   * is announced (assertive) with its fixed text, and focus moves to its heading. The same
   * failure is announced once; a language switch does not announce again.
   */
  function announce() {
    var next = null;
    if (S.view === 'failed' && fromFailure()) {
      var failure = FAILURES.indexOf(S.status.failure) >= 0 ? S.status.failure : 'other';
      next = { key: 'failed:' + failure, text: failedTitle(failure) + ': ' + t('failed.' + failure) };
    } else if (S.view === 'failed') {
      var code = statusCode();
      var reason = code ? code.reason : 'app_failed';
      next = { key: 'code:' + reason, text: errorTitle(reason) + ': ' + t('code.' + reason) };
    } else if (S.view === 'form') {
      var why = S.status && S.status.need === 'invalid' ? t('setup.invalid') : t('setup.sub');
      next = { key: 'form', text: t('setup.title') + ': ' + why };
    }
    var key = next ? next.key : 'view:' + S.view;
    if (key === S.announced) return;
    var first = S.announced === null;
    S.announced = key;
    // The first form on load is not news; a failure always is.
    if (!next || (first && next.key === 'form')) return;
    var region = $('announce');
    region.textContent = '';
    region.textContent = next.text;
    focusTitle();
  }

  /** The app changed something: render it and announce what is news. */
  function changed() {
    render();
    announce();
  }

  /**
   * The app delivered a fixed code with its version (`#status` data-status, data-version).
   * Applied if newer than everything applied so far; then the full status is read again.
   */
  function onPush() {
    var el = $('status');
    var version = el ? Number(el.getAttribute('data-version')) : NaN;
    if (!(version > S.version && version > S.codeVersion)) return;
    S.code = el.getAttribute('data-status');
    S.codeVersion = version;
    changed();
    refresh();
  }

  /** Reads the status (on load, and when the app says it changed, with that version). */
  function refresh(version) {
    if (typeof version === 'number' && version <= S.version) return Promise.resolve();
    return invoke('setup_status').then(
      function (st) {
        if (applyStatus(st)) changed();
      },
      function () {
        render();
      },
    );
  }

  function findChela() {
    S.chela = { searching: true, path: null, status: null };
    var started = request('setup_find_chela', undefined, function (ok, found) {
      S.chela =
        ok && found
          ? { searching: false, path: found.path || null, status: found.status }
          : { searching: false, path: null, status: 'not_found' };
    });
    if (!started) S.chela = { searching: false, path: null, status: null };
  }

  function initForm(st) {
    S.formReady = true;
    S.models = Array.isArray(st.models) ? st.models.slice() : [];
    S.savedModel = st.model || null;
    S.model = S.savedModel && S.models.indexOf(S.savedModel) >= 0 ? S.savedModel : S.models[0] || null;
    S.folder = st.working_directory || null;
    findChela();
  }

  /** The desktop's per-picker cooldown (`picker::COOLDOWN` in desktop/src-tauri/src/picker.rs). */
  var PICKER_COOLDOWN_MS = 750;
  /** The desktop's fixed "not now" refusals: a wait, not a failure (#242). */
  var PICKER_WAIT = ['picker_cooling', 'picker_busy'];

  function cooling(which) {
    return S.coolUntil[which] > Date.now();
  }

  /** Starts `which`'s cooldown and re-renders when it ends. */
  function cool(which) {
    S.coolUntil[which] = Date.now() + PICKER_COOLDOWN_MS;
    setTimeout(render, PICKER_COOLDOWN_MS + 10);
  }

  /**
   * A picker request (it checks what it returns) in the page's single request slot. While the
   * picker's cooldown runs its button is disabled with the reason, and a click does nothing.
   */
  function picking(cmd, which, done, failed) {
    if (S.view !== 'form' || cooling(which)) return;
    request(cmd, undefined, function (ok, value) {
      cool(which);
      if (ok) done(value);
      else if (PICKER_WAIT.indexOf(value) < 0) failed(errKey(value));
    });
  }

  function pickChela() {
    picking(
      'setup_pick_chela',
      'chela',
      function (found) {
        if (found) {
          S.chela = { searching: false, path: found.path || null, status: found.status };
        }
        S.chelaError = null;
        S.saveError = null;
      },
      function (key) {
        S.chelaError = key;
      },
    );
  }

  function pickFolder() {
    picking(
      'setup_pick_folder',
      'folder',
      function (path) {
        if (path) S.folder = path;
        S.folderError = null;
        S.saveError = null;
      },
      function (key) {
        S.folderError = key;
      },
    );
  }

  function useSuggested() {
    var sug = suggested();
    if (!sug || S.view !== 'form' || S.busy) return;
    S.folder = sug;
    S.folderError = null;
    S.saveError = null;
    render();
    $('folder-pick').focus();
  }

  function checkSettings() {
    if (S.view !== 'failed' || !fromFailure() || !S.status.editable || S.busy) return;
    if (!S.formReady) initForm(S.status);
    S.editing = true;
    S.editingSession = S.status.session;
    render();
    focusTitle();
  }

  /** A refused save's key on the field it is about (the form is on screen again). */
  function saveRefused(key) {
    if (/^folder_/.test(key) && FOLDER_ERRORS.indexOf(key.slice('folder_'.length)) >= 0) {
      S.folderError = key.slice('folder_'.length);
      render();
      $('folder-pick').focus();
    } else if (/^chela_(unsupported|not_chela|not_runnable)$/.test(key)) {
      S.chela = { searching: false, path: S.chela.path, status: key.slice('chela_'.length) };
      render();
      $('chela-pick').focus();
    } else {
      S.saveError = 'err.' + errKey(key);
    }
  }

  function save(ev) {
    if (ev) ev.preventDefault();
    if (!canSave()) return;
    var need = !S.chela.path ? 'need.chela' : S.chela.status !== 'ok' ? 'need.chela_ok' : !S.folder ? 'need.folder' : null;
    if (need) {
      S.saveError = need;
      render();
      $(need === 'need.folder' ? 'folder-pick' : 'chela-pick').focus();
      return;
    }
    S.folderError = null;
    S.chelaError = null;
    S.saveError = null;
    var req = { executable: S.chela.path, working_directory: S.folder, model: S.model || '' };
    request(
      'setup_save',
      { request: req },
      function (ok, value) {
        var reply = value && typeof value === 'object' ? value : null;
        // The state the save left, ordered like everything else: an older one (the app already
        // moved on, e.g. a newer failure) changes nothing.
        if (reply && reply.status) {
          if (!applyStatus(reply.status)) return;
        } else if (ok) {
          return;
        }
        S.view = viewFor();
        if (ok && reply.next === 'superseded') {
          announce();
        } else if (ok) {
          focusTitle(); // starting, or saved
        } else {
          saveRefused(reply && typeof reply.error === 'string' ? reply.error : String(value));
        }
      },
      true,
    );
  }

  /** A command the app sent (the configured chela path, quoted, and fixed words), or null. */
  function command(value) {
    if (typeof value !== 'string' || !value || value.length > 4096) return null;
    return /[\u0000-\u001f\u007f]/.test(value) ? null : value;
  }

  /**
   * The sign-in options of a sign-in failure (`setup_cmd::SignInHelp`). The app does not know
   * which AI service failed: it offers each Terminal sign-in chela has, by a fixed label. A
   * Grok command shows only when the app confirmed it, and no command shows without the codex
   * one (no absolute chela path).
   */
  function signInOptions() {
    var help = S.status && S.status.sign_in && typeof S.status.sign_in === 'object' ? S.status.sign_in : {};
    var codex = command(help.codex_command);
    return {
      codex: codex,
      grok: codex ? command(help.grok_command) : null,
      grokUnconfirmed: !!codex && help.grok_unconfirmed === true,
    };
  }

  /**
   * Copies one sign-in command, exactly as shown. Without clipboard access the command is
   * selected instead, so Cmd+C works, and the page says so.
   */
  function copyCommand(which) {
    var text = signInOptions()[which];
    if (!text) return;
    var id = (S.copy ? S.copy.id : 0) + 1;
    function settle(state) {
      if (S.copy && S.copy.id > id) return;
      S.copy = { which: which, state: state, id: id };
      if (state === 'failed') {
        var code = $('signin-cmd-' + which);
        var selection = window.getSelection && window.getSelection();
        if (code && selection) {
          var range = document.createRange();
          range.selectNodeContents(code);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } else {
        setTimeout(function () {
          if (S.copy && S.copy.id === id) {
            S.copy = null;
            render();
          }
        }, COPIED_MS);
      }
      render();
    }
    S.copy = { which: which, state: null, id: id };
    var clip = navigator.clipboard;
    var written;
    try {
      written = clip && typeof clip.writeText === 'function' ? clip.writeText(text) : Promise.reject('none');
    } catch (e) {
      written = Promise.reject(e);
    }
    Promise.resolve(written).then(
      function () {
        settle('copied');
      },
      function () {
        settle('failed');
      },
    );
  }

  /**
   * The sign-in steps: 1. sign in again, by the option for the service the person uses
   * (ChatGPT, Grok, an API key or another service), 2. reopen. Fixed text and the app's
   * commands only.
   */
  function renderSignIn(failure) {
    var show = failure === 'sign_in';
    $('signin').hidden = !show;
    if (!show) return;
    var o = signInOptions();
    setText('signin-pick', t('signin.pick'));
    $('signin-device').hidden = !o.codex;
    setText('signin-device', t('signin.device'));
    $('signin-opt-codex').hidden = !o.codex;
    $('signin-opt-grok').hidden = !o.codex;
    $('signin-opt-nopath').hidden = !!o.codex;
    setText('signin-label-codex', t('signin.if_chatgpt'));
    setText('signin-label-grok', t('signin.if_grok'));
    setText('signin-label-nopath', t('signin.if_subscription'));
    setText('signin-nopath', t('signin.no_path'));
    setText('signin-label-key', t('signin.if_key'));
    setText('signin-key', t('signin.key'));
    ['codex', 'grok'].forEach(function (which) {
      var value = o[which];
      $('signin-card-' + which).hidden = !value;
      setText('signin-cmd-' + which, value || '');
      var copied = !!S.copy && S.copy.which === which && S.copy.state === 'copied';
      setText('signin-copy-' + which, t(copied ? 'signin.copied' : 'signin.copy'));
    });
    $('signin-grok-unconfirmed').hidden = !o.grokUnconfirmed;
    setText('signin-grok-unconfirmed', t('signin.grok_unconfirmed'));
    setText('signin-reopen', t('signin.reopen'));
    var state = S.copy ? S.copy.state : null;
    setMsg(
      'signin-copy-msg',
      state === 'copied' ? t('signin.copied') : state === 'failed' ? t('signin.copy_failed') : '',
      state === 'failed' ? 'warn' : '',
    );
  }

  // ---- rendering: everything on screen comes from S.view and the data above ----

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

  function suggested() {
    var st = S.status || {};
    return typeof st.suggested_folder === 'string' && st.suggested_folder ? st.suggested_folder : null;
  }

  /** A picker's cooldown reason (#242): shown and describing its button only while it waits. */
  function renderWait(which) {
    var wait = cooling(which);
    var el = $(which + '-wait');
    el.hidden = !wait;
    setText(which + '-wait', wait ? t('picker.wait') : '');
    // The chela button is also described by the show-hidden-folders hint (#366).
    var hint = which === 'chela' ? ' chela-hidden-hint' : '';
    if (wait) $(which + '-pick').setAttribute('aria-describedby', which + '-wait' + hint);
    else if (hint) $(which + '-pick').setAttribute('aria-describedby', 'chela-hidden-hint');
    else $(which + '-pick').removeAttribute('aria-describedby');
  }

  /** The platform's shortcut for showing hidden folders in the file window: chela often sits in one (#366). */
  function hiddenHintKey() {
    return /Mac/i.test(navigator.platform || '') ? 'chela.hidden_hint_mac' : 'chela.hidden_hint_linux';
  }

  function renderForm() {
    var st = S.status || {};
    var saving = S.view === 'saving';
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
      if (S.chelaError) setMsg('chela-msg', t('err.' + S.chelaError), 'bad');
      else if (CHELA_STATUS.indexOf(c.status) >= 0)
        setMsg('chela-msg', t('chela.' + c.status), c.status === 'ok' ? 'ok' : 'bad');
      else setMsg('chela-msg', '');
    }
    setText('chela-pick', t('chela.choose'));
    setText('chela-hidden-hint', t(hiddenHintKey()));
    // The name starts with the visible text (WCAG 2.5.3), then says what is chosen.
    $('chela-pick').setAttribute('aria-label', t('chela.choose') + ' ' + t('chela.label'));
    renderWait('chela');

    setText('folder-label', t('folder.label'));
    setText('folder-name', S.folder ? basename(S.folder) : t('folder.none'));
    setText('folder-path', S.folder || '');
    setText('folder-pick', t('folder.choose'));
    $('folder-pick').setAttribute('aria-label', t('folder.choose') + ' ' + t('folder.label'));
    renderWait('folder');
    var sug = suggested();
    $('folder-suggest').hidden = !sug || !!S.folder;
    setText('folder-suggest', t('folder.suggest'));
    $('folder-new').hidden = !(sug && S.folder === sug && !st.suggested_folder_exists);
    setText('folder-new', t('folder.new'));
    // Promise folder-only writes only where the app runs chela confined to it (macOS today).
    setText('folder-help', st.folder_confined === true ? t('folder.help') : t('folder.help_open'));
    var folderMsg = '';
    if (FOLDER_ERRORS.indexOf(S.folderError) >= 0) folderMsg = t('folder.' + S.folderError);
    else if (S.folderError) folderMsg = t('err.' + S.folderError);
    setMsg('folder-msg', folderMsg, 'bad');

    setText('model-label', t('model.label'));
    setText('model-honest', t('model.honest'));
    renderModels();

    setMsg('save-msg', S.saveError ? t(S.saveError) : '', 'bad');
    setText('save', saving ? t('save.busy') : fromFailure() ? t('save.only') : t('save.start'));
    // Disabled controls: anything that would start a request, while one is in flight (also
    // the whole save), a picker while its cooldown runs (#242); the model list only while saving.
    setDisabled('chela-pick', !!S.busy || cooling('chela'));
    setDisabled('folder-pick', !!S.busy || cooling('folder'));
    setDisabled('folder-suggest', !!S.busy);
    $('model').disabled = saving;
    setDisabled('save', !canSave());
  }

  function render() {
    var view = (S.view = viewFor());
    // Leaving the form or a failure for another view: the next failure or reopened form is news.
    if (S.announced !== null && view !== 'failed' && view !== 'form') S.announced = 'view:' + view;
    var code = statusCode();
    document.documentElement.lang = S.lang;
    setText('lang', t('lang.switch'));
    $('lang').setAttribute('lang', S.lang === 'en' ? 'th' : 'en');
    $('lang').setAttribute('aria-label', t('lang.switch_aria'));
    // The `failed` state shows the app's failure when it reported one, else its code.
    var appFailure = view === 'failed' && fromFailure();
    var shown = {
      'view-starting': view === 'starting',
      'view-setup': view === 'form' || view === 'saving',
      'view-failed': appFailure,
      'view-error': view === 'failed' && !appFailure,
      'view-saved': view === 'saved',
    };
    Object.keys(shown).forEach(function (id) {
      $(id).hidden = !shown[id];
    });
    var title = '';
    var sub = '';
    if (view === 'starting') {
      title = t('starting.title');
      setText('starting-text', t('starting.wait'));
    } else if (view === 'form' || view === 'saving') {
      title = t('setup.title');
      sub = t('setup.sub');
      renderForm();
    } else if (appFailure) {
      var failure = FAILURES.indexOf(S.status.failure) >= 0 ? S.status.failure : 'other';
      title = failedTitle(failure);
      setText('failed-text', t('failed.' + failure));
      $('failed-change').hidden = !S.status.editable;
      setDisabled('failed-change', !!S.busy);
      setText('failed-change', t('failed.change'));
      setText('failed-reopen', t('failed.reopen'));
    } else if (view === 'failed') {
      var reason = code ? code.reason : 'app_failed';
      title = errorTitle(reason);
      sub = reason === 'sign_in_required' ? '' : t('error.sub');
      setText('error-text', t('code.' + reason));
    } else {
      title = t('saved.title');
      setText('saved-text', t('saved.body'));
    }
    renderSignIn(appFailure ? S.status.failure : null);
    setText('title', title);
    setText('subtitle', sub);
    // An unconfirmed stop is kept on screen whatever the view.
    $('stop-note').hidden = !(code && code.stop);
    setText('stop-note', t('code.stop_unconfirmed'));
  }

  /** After a change the person caused: move focus to the new view's heading. */
  function focusTitle() {
    var h = $('title');
    h.setAttribute('tabindex', '-1');
    h.focus();
  }

  function init() {
    $('lang').addEventListener('click', function () {
      S.lang = S.lang === 'en' ? 'th' : 'en';
      S.langChosen = true;
      render();
    });
    $('chela-pick').addEventListener('click', pickChela);
    $('folder-pick').addEventListener('click', pickFolder);
    $('folder-suggest').addEventListener('click', useSuggested);
    $('model').addEventListener('change', function (ev) {
      if (S.view === 'form') S.model = ev.target.value;
    });
    $('view-setup').addEventListener('submit', save);
    $('failed-change').addEventListener('click', checkSettings);
    ['codex', 'grok'].forEach(function (which) {
      $('signin-copy-' + which).addEventListener('click', function () {
        copyCommand(which);
      });
    });
    var status = $('status');
    if (status && typeof MutationObserver === 'function') {
      new MutationObserver(onPush).observe(status, {
        attributes: true,
        attributeFilter: ['data-status', 'data-version'],
      });
    }
    window.chelaSetupRefresh = function (version) {
      return refresh(version);
    };
    render();
    // A code delivered before this script ran is applied like any push.
    if (status && status.hasAttribute('data-status')) onPush();
    refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
