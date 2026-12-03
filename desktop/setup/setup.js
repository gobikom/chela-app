"use strict";

const copy = {
  en: {
    title: "Set up Chela App", intro: "Choose the local executable, working folder, and model.",
    executable: "Chela executable", directory: "Working folder", model: "Model ID",
    browseFile: "Browse file…", browseFolder: "Browse folder…", start: "Save and start",
    invalidExecutable: "Choose a valid Chela executable using its full path.",
    invalidDirectory: "Choose an existing working folder using its full path.",
    invalidModel: "Enter a model ID of up to 200 characters.",
    invalidSettings: "Saved settings could not be read. Review the fields and save again.",
    saveFailed: "Settings could not be saved. Check access to the app configuration folder.",
    diagnosticsRequired: "Cannot start safely. Restart the app and check its diagnostics.",
    busy: "A bridge is already starting, running, or stopping.",
    pickerFailed: "The picker could not open. Enter the path manually.",
    unavailable: "Setup could not complete. Restart the desktop app and try again.",
    starting: "Starting…", startFailed: "Chela could not start. Check the settings and try again.",
    missingUi: "Build the chat UI and set CHELA_APP_UI_DIR to its dist folder.",
  },
  th: {
    title: "ตั้งค่า Chela App", intro: "เลือกไฟล์โปรแกรม โฟลเดอร์ทำงาน และโมเดล",
    executable: "ไฟล์โปรแกรม Chela", directory: "โฟลเดอร์ทำงาน", model: "รหัสโมเดล",
    browseFile: "เลือกไฟล์…", browseFolder: "เลือกโฟลเดอร์…", start: "บันทึกและเริ่ม",
    invalidExecutable: "เลือกไฟล์โปรแกรม Chela ที่ใช้งานได้โดยระบุพาธเต็ม",
    invalidDirectory: "เลือกโฟลเดอร์ทำงานที่มีอยู่โดยระบุพาธเต็ม",
    invalidModel: "กรอกรหัสโมเดลไม่เกิน 200 ตัวอักษร",
    invalidSettings: "อ่านการตั้งค่าที่บันทึกไว้ไม่ได้ โปรดตรวจข้อมูลแล้วบันทึกอีกครั้ง",
    saveFailed: "บันทึกการตั้งค่าไม่ได้ โปรดตรวจสิทธิ์เข้าถึงโฟลเดอร์การตั้งค่า",
    diagnosticsRequired: "เริ่มโปรแกรมอย่างปลอดภัยไม่ได้ โปรดเปิดแอปใหม่และตรวจข้อมูลวินิจฉัย",
    busy: "บริดจ์กำลังเริ่ม ทำงาน หรือหยุดอยู่",
    pickerFailed: "เปิดหน้าต่างเลือกไม่ได้ โปรดกรอกพาธเอง",
    unavailable: "ตั้งค่าไม่สำเร็จ โปรดเปิดแอปเดสก์ท็อปใหม่แล้วลองอีกครั้ง",
    starting: "กำลังเริ่ม…", startFailed: "เริ่ม Chela ไม่สำเร็จ โปรดตรวจการตั้งค่าแล้วลองอีกครั้ง",
    missingUi: "โปรด build UI แชตและตั้ง CHELA_APP_UI_DIR ให้ชี้ไปยังโฟลเดอร์ dist",
  },
};
const byId = (id) => document.getElementById(id);
const language = byId("language");
const status = byId("status");
const fields = byId("fields");
const keys = ["chela", "cwd", "model"];
const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
const labels = () => copy[language.value];
let last = "";
function report(key) {
  last = Object.hasOwn(labels(), key) ? key : "unavailable";
  status.textContent = labels()[last];
}
function translate() {
  document.documentElement.lang = language.value;
  document.querySelectorAll("[data-copy]").forEach((el) => { el.textContent = labels()[el.dataset.copy]; });
  if (last && Object.values(copy).some((set) => set[last] === status.textContent)) report(last);
}
language.value = navigator.language.startsWith("th") ? "th" : "en";
language.addEventListener("change", translate);
translate();
document.querySelectorAll("[data-pick]").forEach((button) => button.addEventListener("click", async () => {
  fields.disabled = true;
  try {
    const label = button.dataset.pick;
    const path = await invoke("plugin:dialog|open", { options: { directory: label === "cwd" } });
    if (typeof path === "string") byId(label).value = path;
    else if (path !== null) report("pickerFailed");
  } catch {
    report("pickerFailed");
  } finally {
    fields.disabled = false;
  }
}));
byId("settings").addEventListener("submit", async (event) => {
  event.preventDefault();
  fields.disabled = true;
  report("starting");
  try {
    const settings = Object.fromEntries(keys.map((key) => [key, byId(key).value]));
    await invoke("save_settings", { settings });
    await invoke("start");
  } catch (error) {
    report(typeof error === "string" ? error : "unavailable");
    fields.disabled = false;
  }
});
(async () => {
  try {
    const settings = await invoke("settings_form");
    keys.forEach((key) => { byId(key).value = settings[key]; });
    fields.disabled = false;
  } catch {
    report("unavailable");
  }
})();
