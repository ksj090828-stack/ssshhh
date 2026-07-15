"use strict";

const DB_NAME = "now-schedule-offline-db";
const DB_VERSION = 1;
const SCHEDULE_STORE = "schedules";
const OLD_SCHEDULE_KEY = "now-schedule:schedules:v1";
const THEME_KEY = "now-schedule:theme:v2";
const NOTIFIED_KEY = "now-schedule:notified:v2";
const SYNC_PULSE_KEY = "now-schedule:sync-pulse:v2";
const ALLOWED_REMINDERS = Object.freeze([0, 5, 10, 30, 60, 1440]);

const CATEGORY_LABELS = Object.freeze({
  study: "공부",
  work: "업무",
  exercise: "운동",
  personal: "개인",
  other: "기타"
});

const PRIORITY_LABELS = Object.freeze({ high: "중요", normal: "보통", low: "낮음" });
const CATEGORY_VALUES = new Set(Object.keys(CATEGORY_LABELS));
const PRIORITY_VALUES = new Set(Object.keys(PRIORITY_LABELS));

const state = {
  db: null,
  schedules: [],
  search: "",
  period: "upcoming",
  category: "all",
  channel: null,
  serviceWorkerRegistration: null,
  initialized: false,
  lastRenderedMinuteKey: "",
  lastRenderedDateKey: ""
};

const el = {};

window.addEventListener("DOMContentLoaded", () => {
  void initializeApp();
});

async function initializeApp() {
  cacheElements();
  bindEvents();
  applySavedTheme();
  updateClockAndRealtimePanels();
  window.setInterval(updateClockAndRealtimePanels, 1000);
  window.setInterval(() => void checkScheduleNotifications(), 15000);
  updateConnectionStatus();

  try {
    state.db = await openDatabase();
    setStatus(el.storageStatus, "정상", "good");
    await migrateOldSchedules();
    await reloadSchedules();
  } catch (error) {
    console.error("IndexedDB 초기화 실패", error);
    setStatus(el.storageStatus, "사용 불가", "bad");
    showToast("브라우저 저장소를 열지 못했습니다. 시크릿 모드나 저장소 권한을 확인하세요.", "error", 7000);
  }

  setupTabSynchronization();
  await registerServiceWorker();
  refreshNotificationButton();
  renderHolidays();
  renderAll();
  state.initialized = true;
  void checkScheduleNotifications();
}

function cacheElements() {
  const ids = [
    "notificationButton", "helpButton", "themeButton", "liveClock", "liveDate",
    "connectionDot", "connectionText", "focusContent", "holidayContent",
    "nextEventTitle", "nextEventMeta", "nextEventCountdown", "addScheduleButton",
    "searchInput", "periodFilter", "categoryFilter", "scheduleList", "todayCount",
    "completedCount", "upcomingCount", "completionRate", "storageStatus", "offlineStatus",
    "syncStatus", "exportButton", "importInput", "clearExpiredButton", "clearCompletedButton", "scheduleDialog",
    "scheduleForm", "scheduleDialogTitle", "scheduleId", "titleInput", "startInput",
    "endInput", "scheduleCategoryInput", "priorityInput", "reminderInput", "locationInput",
    "memoInput", "helpDialog", "toastRegion"
  ];

  for (const id of ids) {
    const node = document.getElementById(id);
    if (!node) throw new Error(`필수 화면 요소가 없습니다: #${id}`);
    el[id] = node;
  }
}

function bindEvents() {
  el.addScheduleButton.addEventListener("click", () => openScheduleDialog());
  el.scheduleForm.addEventListener("submit", (event) => void handleScheduleSubmit(event));
  el.scheduleList.addEventListener("click", (event) => void handleScheduleListClick(event));
  el.scheduleList.addEventListener("change", (event) => void handleScheduleListChange(event));
  el.focusContent.addEventListener("click", (event) => void handleFocusClick(event));

  el.searchInput.addEventListener("input", () => {
    state.search = el.searchInput.value.trim().toLocaleLowerCase("ko-KR");
    renderScheduleList();
  });
  el.periodFilter.addEventListener("change", () => {
    state.period = el.periodFilter.value;
    renderScheduleList();
  });
  el.categoryFilter.addEventListener("change", () => {
    state.category = el.categoryFilter.value;
    renderScheduleList();
  });

  el.notificationButton.addEventListener("click", () => void requestNotificationPermission());
  el.helpButton.addEventListener("click", () => openDialog(el.helpDialog));
  el.themeButton.addEventListener("click", toggleTheme);
  el.exportButton.addEventListener("click", exportSchedules);
  el.importInput.addEventListener("change", (event) => void importSchedules(event));
  el.clearExpiredButton.addEventListener("click", () => void clearExpiredSchedules());
  el.clearCompletedButton.addEventListener("click", () => void clearCompletedSchedules());

  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-close-dialog]");
    if (!button) return;
    const dialog = document.getElementById(button.dataset.closeDialog || "");
    if (dialog instanceof HTMLDialogElement) dialog.close();
  });

  for (const dialog of document.querySelectorAll("dialog")) {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
  }

  window.addEventListener("online", updateConnectionStatus);
  window.addEventListener("offline", updateConnectionStatus);
  window.addEventListener("storage", (event) => {
    if (event.key === SYNC_PULSE_KEY) void reloadSchedulesAndRender();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void reloadSchedulesAndRender();
      void checkScheduleNotifications();
    }
  });
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB를 지원하지 않는 브라우저입니다."));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SCHEDULE_STORE)) {
        const store = db.createObjectStore(SCHEDULE_STORE, { keyPath: "id" });
        store.createIndex("start", "start", { unique: false });
        store.createIndex("completed", "completed", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB 연결에 실패했습니다."));
    request.onblocked = () => reject(new Error("다른 탭이 이전 데이터베이스를 사용 중입니다."));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("저장 작업에 실패했습니다."));
    transaction.onabort = () => reject(transaction.error || new Error("저장 작업이 취소됐습니다."));
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("데이터 요청에 실패했습니다."));
  });
}

async function getAllSchedulesFromDb() {
  if (!state.db) return [];
  const transaction = state.db.transaction(SCHEDULE_STORE, "readonly");
  const done = transactionDone(transaction);
  const request = transaction.objectStore(SCHEDULE_STORE).getAll();
  const result = await requestResult(request);
  await done;
  return sanitizeSchedules(result);
}

async function putScheduleInDb(schedule) {
  ensureDatabase();
  const transaction = state.db.transaction(SCHEDULE_STORE, "readwrite");
  const done = transactionDone(transaction);
  transaction.objectStore(SCHEDULE_STORE).put(schedule);
  await done;
}

async function deleteScheduleFromDb(id) {
  ensureDatabase();
  const transaction = state.db.transaction(SCHEDULE_STORE, "readwrite");
  const done = transactionDone(transaction);
  transaction.objectStore(SCHEDULE_STORE).delete(id);
  await done;
}

async function replaceSchedulesInDb(schedules) {
  ensureDatabase();
  const transaction = state.db.transaction(SCHEDULE_STORE, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(SCHEDULE_STORE);
  store.clear();
  for (const schedule of schedules) store.put(schedule);
  await done;
}

function ensureDatabase() {
  if (!state.db) throw new Error("브라우저 저장소가 준비되지 않았습니다.");
}

async function migrateOldSchedules() {
  if (!state.db) return;
  const existing = await getAllSchedulesFromDb();
  if (existing.length) return;

  const raw = localStorage.getItem(OLD_SCHEDULE_KEY);
  if (!raw) return;

  try {
    const migrated = sanitizeSchedules(JSON.parse(raw));
    if (!migrated.length) return;
    await replaceSchedulesInDb(migrated);
    localStorage.removeItem(OLD_SCHEDULE_KEY);
    showToast(`기존 일정 ${migrated.length}개를 새 저장소로 옮겼습니다.`, "success", 5000);
  } catch (error) {
    console.warn("기존 일정 이전 실패", error);
  }
}

async function reloadSchedules() {
  state.schedules = (await getAllSchedulesFromDb()).sort(compareSchedules);
}

async function reloadSchedulesAndRender() {
  if (!state.db) return;
  try {
    await reloadSchedules();
    renderAll();
  } catch (error) {
    console.error("일정 새로고침 실패", error);
  }
}

function setupTabSynchronization() {
  if ("BroadcastChannel" in window) {
    state.channel = new BroadcastChannel("now-schedule-offline-sync");
    state.channel.addEventListener("message", () => void reloadSchedulesAndRender());
    setStatus(el.syncStatus, "즉시 반영", "good");
  } else {
    setStatus(el.syncStatus, "기본 반영", "warn");
  }
}

function announceDataChange() {
  state.channel?.postMessage({ type: "schedules-changed", at: Date.now() });
  try {
    localStorage.setItem(SYNC_PULSE_KEY, String(Date.now()));
  } catch (error) {
    console.warn("탭 동기화 신호 저장 실패", error);
  }
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    setStatus(el.offlineStatus, "미지원", "bad");
    return;
  }

  if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    setStatus(el.offlineStatus, "HTTPS 필요", "warn");
    return;
  }

  try {
    state.serviceWorkerRegistration = await navigator.serviceWorker.register("./sw.js");
    await navigator.serviceWorker.ready;
    setStatus(el.offlineStatus, "사용 가능", "good");
  } catch (error) {
    console.warn("서비스 워커 등록 실패", error);
    setStatus(el.offlineStatus, "등록 실패", "warn");
  }
}

function updateConnectionStatus() {
  const online = navigator.onLine;
  el.connectionDot.classList.toggle("online", online);
  el.connectionDot.classList.toggle("offline", !online);
  el.connectionText.textContent = online
    ? "온라인 · 일정은 브라우저에 안전하게 저장됩니다"
    : "오프라인 · 저장된 일정 기능은 계속 사용할 수 있습니다";
}

function renderAll() {
  renderScheduleList();
  renderStats();
  updateClockAndRealtimePanels();
}

function updateClockAndRealtimePanels() {
  const now = new Date();
  el.liveClock.textContent = new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(now);
  el.liveDate.textContent = new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long"
  }).format(now);

  renderNextEvent(now);
  renderFocus(now);

  const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
  if (state.lastRenderedMinuteKey !== minuteKey) {
    state.lastRenderedMinuteKey = minuteKey;
    renderScheduleList();
    renderStats();
  }

  const dateKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  if (state.lastRenderedDateKey !== dateKey) {
    state.lastRenderedDateKey = dateKey;
    renderHolidays();
  }
}

function renderFocus(now = new Date()) {
  const active = state.schedules
    .filter((item) => !item.completed && new Date(item.start) <= now && new Date(item.end) > now)
    .sort((a, b) => new Date(a.end) - new Date(b.end))[0];

  if (active) {
    el.focusContent.innerHTML = `
      <div class="focus-card active">
        <span class="tag active">진행 중</span>
        <h3>${escapeHtml(active.title)}</h3>
        <p>${formatScheduleRange(active)}${active.location ? ` · ${escapeHtml(active.location)}` : ""}</p>
        <div class="focus-timer">종료까지 ${formatDuration(new Date(active.end) - now)}</div>
      </div>`;
    return;
  }

  const overdue = state.schedules
    .filter((item) => !item.completed && new Date(item.end) <= now)
    .sort((a, b) => new Date(b.end) - new Date(a.end))[0];

  if (overdue) {
    el.focusContent.innerHTML = `
      <div class="focus-card overdue">
        <span class="tag overdue">미완료</span>
        <h3>${escapeHtml(overdue.title)}</h3>
        <p>${formatScheduleRange(overdue)}</p>
        <div class="focus-timer">종료 후 ${formatDuration(now - new Date(overdue.end))}</div>
        <div class="focus-actions">
          <button class="button button-danger-soft button-small" type="button" data-focus-action="delete" data-id="${escapeHtml(overdue.id)}">이 일정 삭제</button>
        </div>
      </div>`;
    return;
  }

  const next = getNextEvent(now);
  if (next) {
    el.focusContent.innerHTML = `
      <div class="focus-card">
        <span class="tag">다음 일정</span>
        <h3>${escapeHtml(next.title)}</h3>
        <p>${formatScheduleRange(next)}</p>
        <div class="focus-timer">시작까지 ${formatDuration(new Date(next.start) - now)}</div>
      </div>`;
    return;
  }

  el.focusContent.innerHTML = `<p class="empty-inline">현재 진행 중이거나 예정된 일정이 없습니다.</p>`;
}

function renderHolidays() {
  const holidays = Array.isArray(window.APP_HOLIDAYS) ? window.APP_HOLIDAYS : [];
  const today = startOfDay(new Date());
  const upcoming = holidays
    .filter((holiday) => parseDateOnly(holiday.date) >= today)
    .slice(0, 4);

  if (!upcoming.length) {
    el.holidayContent.innerHTML = `<p class="empty-inline">2026년 남은 공휴일 데이터가 없습니다.</p>`;
    return;
  }

  el.holidayContent.innerHTML = `<div class="holiday-list">${upcoming.map((holiday) => {
    const date = parseDateOnly(holiday.date);
    const diffDays = Math.round((date - today) / 86400000);
    const relative = diffDays === 0 ? "오늘" : diffDays === 1 ? "내일" : `${diffDays}일 후`;
    return `
      <div class="holiday-item">
        <div>
          <strong>${escapeHtml(holiday.name)}</strong>
          <span class="holiday-type">${escapeHtml(holiday.type || "공휴일")} · ${relative}</span>
        </div>
        <span class="holiday-date">${formatShortDate(date)}</span>
      </div>`;
  }).join("")}</div>`;
}

function renderScheduleList() {
  const filtered = getFilteredSchedules();
  if (!filtered.length) {
    el.scheduleList.innerHTML = `<div class="schedule-empty">조건에 맞는 일정이 없습니다.</div>`;
    return;
  }
  el.scheduleList.innerHTML = filtered.map(createScheduleCardHtml).join("");
}

function getFilteredSchedules() {
  const now = new Date();
  const todayStart = startOfDay(now);
  const tomorrowStart = addDays(todayStart, 1);

  return state.schedules.filter((item) => {
    const start = new Date(item.start);
    const end = new Date(item.end);
    const haystack = `${item.title} ${item.memo} ${item.location}`.toLocaleLowerCase("ko-KR");

    if (state.search && !haystack.includes(state.search)) return false;
    if (state.category !== "all" && item.category !== state.category) return false;

    switch (state.period) {
      case "today":
        return start < tomorrowStart && end > todayStart;
      case "upcoming":
        return !item.completed && end >= now;
      case "completed":
        return item.completed;
      case "expired":
        return end <= now;
      case "all":
      default:
        return true;
    }
  }).sort(compareSchedules);
}

function createScheduleCardHtml(item) {
  const now = new Date();
  const start = new Date(item.start);
  const end = new Date(item.end);
  const active = !item.completed && start <= now && end > now;
  const overdue = !item.completed && end <= now;
  const statusTag = active
    ? `<span class="tag active">진행 중</span>`
    : overdue
      ? `<span class="tag overdue">미완료</span>`
      : "";
  const priorityTag = item.priority === "high" ? `<span class="tag high">중요</span>` : "";

  return `
    <article class="schedule-card${item.completed ? " completed" : ""}" data-id="${escapeHtml(item.id)}">
      <input class="complete-checkbox" type="checkbox" data-action="complete" aria-label="일정 완료 상태" ${item.completed ? "checked" : ""} />
      <div class="schedule-body">
        <div class="schedule-title-row">
          <h3 class="schedule-title">${escapeHtml(item.title)}</h3>
          <span class="tag">${escapeHtml(CATEGORY_LABELS[item.category] || "기타")}</span>
          ${priorityTag}${statusTag}
        </div>
        <div class="schedule-meta">${formatScheduleRange(item)}${item.location ? ` · ${escapeHtml(item.location)}` : ""} · 알림 ${formatReminder(item.reminderMinutes)}</div>
        ${item.memo ? `<p class="schedule-note">${escapeHtml(item.memo)}</p>` : ""}
      </div>
      <div class="schedule-actions">
        <button class="icon-button" type="button" data-action="edit" aria-label="일정 수정" title="수정">✎</button>
        <button class="icon-button danger" type="button" data-action="delete" aria-label="일정 삭제" title="삭제">⌫</button>
      </div>
    </article>`;
}

function renderStats() {
  const now = new Date();
  const todayStart = startOfDay(now);
  const tomorrowStart = addDays(todayStart, 1);
  const todayItems = state.schedules.filter((item) => {
    const start = new Date(item.start);
    const end = new Date(item.end);
    return start < tomorrowStart && end > todayStart;
  });
  const completed = todayItems.filter((item) => item.completed).length;
  const upcoming = state.schedules.filter((item) => !item.completed && new Date(item.end) >= now).length;
  el.todayCount.textContent = String(todayItems.length);
  el.completedCount.textContent = String(completed);
  el.upcomingCount.textContent = String(upcoming);
  el.completionRate.textContent = todayItems.length ? `${Math.round((completed / todayItems.length) * 100)}%` : "0%";
}

function renderNextEvent(now = new Date()) {
  const next = getNextEvent(now);
  if (!next) {
    el.nextEventTitle.textContent = "예정된 일정이 없습니다";
    el.nextEventMeta.textContent = "새 일정을 등록해 시작해 보세요.";
    el.nextEventCountdown.textContent = "--";
    return;
  }

  const start = new Date(next.start);
  const end = new Date(next.end);
  const active = start <= now && end > now;
  el.nextEventTitle.textContent = next.title;
  el.nextEventMeta.textContent = `${formatScheduleRange(next)}${next.location ? ` · ${next.location}` : ""}`;
  el.nextEventCountdown.textContent = active
    ? `종료까지 ${formatDuration(end - now)}`
    : `시작까지 ${formatDuration(start - now)}`;
}

function getNextEvent(now = new Date()) {
  return state.schedules
    .filter((item) => !item.completed && new Date(item.end) > now)
    .sort((a, b) => {
      const aStart = new Date(a.start);
      const bStart = new Date(b.start);
      const aActive = aStart <= now;
      const bActive = bStart <= now;
      if (aActive !== bActive) return aActive ? -1 : 1;
      return aStart - bStart;
    })[0] || null;
}

function openScheduleDialog(schedule = null) {
  clearFormErrors();
  el.scheduleForm.reset();
  el.scheduleId.value = "";
  el.scheduleCategoryInput.value = "study";
  el.priorityInput.value = "normal";
  el.reminderInput.value = "10";

  if (schedule) {
    el.scheduleDialogTitle.textContent = "일정 수정";
    el.scheduleId.value = schedule.id;
    el.titleInput.value = schedule.title;
    el.startInput.value = toDateTimeLocal(new Date(schedule.start));
    el.endInput.value = toDateTimeLocal(new Date(schedule.end));
    el.scheduleCategoryInput.value = schedule.category;
    el.priorityInput.value = schedule.priority;
    el.reminderInput.value = String(schedule.reminderMinutes);
    el.locationInput.value = schedule.location;
    el.memoInput.value = schedule.memo;
  } else {
    el.scheduleDialogTitle.textContent = "새 일정 추가";
    const defaultStart = roundUpToNextHalfHour(new Date());
    const defaultEnd = new Date(defaultStart.getTime() + 60 * 60 * 1000);
    el.startInput.value = toDateTimeLocal(defaultStart);
    el.endInput.value = toDateTimeLocal(defaultEnd);
  }

  openDialog(el.scheduleDialog);
  window.setTimeout(() => el.titleInput.focus(), 50);
}

async function handleScheduleSubmit(event) {
  event.preventDefault();
  clearFormErrors();
  if (!state.db) {
    showToast("저장소가 준비되지 않아 일정을 저장할 수 없습니다.", "error");
    return;
  }

  const title = el.titleInput.value.trim();
  const start = new Date(el.startInput.value);
  const end = new Date(el.endInput.value);
  let valid = true;

  if (!title) {
    setFormError("titleInput", "제목을 입력하세요.");
    valid = false;
  }
  if (Number.isNaN(start.getTime())) {
    setFormError("startInput", "올바른 시작 시각을 입력하세요.");
    valid = false;
  }
  if (Number.isNaN(end.getTime())) {
    setFormError("endInput", "올바른 종료 시각을 입력하세요.");
    valid = false;
  }
  if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end <= start) {
    setFormError("endInput", "종료 시각은 시작 시각보다 늦어야 합니다.");
    valid = false;
  }
  if (!valid) return;

  const existing = state.schedules.find((item) => item.id === el.scheduleId.value);
  const nowIso = new Date().toISOString();
  const schedule = sanitizeSchedule({
    id: existing?.id || createId(),
    title,
    start: start.toISOString(),
    end: end.toISOString(),
    category: el.scheduleCategoryInput.value,
    priority: el.priorityInput.value,
    reminderMinutes: Number(el.reminderInput.value),
    location: el.locationInput.value.trim(),
    memo: el.memoInput.value.trim(),
    completed: existing?.completed || false,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso
  });

  if (!schedule) {
    showToast("일정 데이터를 만들지 못했습니다.", "error");
    return;
  }

  try {
    await putScheduleInDb(schedule);
    await reloadSchedules();
    announceDataChange();
    renderAll();
    el.scheduleDialog.close();
    showToast(existing ? "일정을 수정했습니다." : "일정을 추가했습니다.", "success");
  } catch (error) {
    console.error("일정 저장 실패", error);
    showToast("일정을 저장하지 못했습니다.", "error");
  }
}

async function handleScheduleListClick(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const card = button.closest("[data-id]");
  const schedule = state.schedules.find((item) => item.id === card?.dataset.id);
  if (!schedule) return;

  if (button.dataset.action === "edit") {
    openScheduleDialog(schedule);
    return;
  }

  if (button.dataset.action === "delete") {
    await deleteScheduleWithConfirmation(schedule);
  }
}

async function handleFocusClick(event) {
  const button = event.target.closest("button[data-focus-action]");
  if (!button || button.dataset.focusAction !== "delete") return;
  const schedule = state.schedules.find((item) => item.id === button.dataset.id);
  if (!schedule) {
    showToast("이미 삭제되었거나 찾을 수 없는 일정입니다.");
    return;
  }
  await deleteScheduleWithConfirmation(schedule);
}

async function deleteScheduleWithConfirmation(schedule) {
  if (!window.confirm(`“${schedule.title}” 일정을 삭제할까요?`)) return;
  try {
    await deleteScheduleFromDb(schedule.id);
    await reloadSchedules();
    announceDataChange();
    renderAll();
    showToast("일정을 삭제했습니다.", "success");
  } catch (error) {
    console.error("일정 삭제 실패", error);
    showToast("일정을 삭제하지 못했습니다.", "error");
  }
}

async function handleScheduleListChange(event) {
  const checkbox = event.target.closest('input[data-action="complete"]');
  if (!checkbox) return;
  const card = checkbox.closest("[data-id]");
  const schedule = state.schedules.find((item) => item.id === card?.dataset.id);
  if (!schedule) return;

  const updated = { ...schedule, completed: checkbox.checked, updatedAt: new Date().toISOString() };
  try {
    await putScheduleInDb(updated);
    await reloadSchedules();
    announceDataChange();
    renderAll();
    showToast(checkbox.checked ? "일정을 완료했습니다." : "일정을 다시 진행 상태로 바꿨습니다.");
  } catch (error) {
    checkbox.checked = !checkbox.checked;
    console.error("완료 상태 변경 실패", error);
    showToast("완료 상태를 저장하지 못했습니다.", "error");
  }
}

async function clearExpiredSchedules() {
  const now = new Date();
  const expired = state.schedules.filter((item) => new Date(item.end) <= now);
  if (!expired.length) {
    showToast("정리할 끝난 일정이 없습니다.");
    return;
  }

  const unfinishedCount = expired.filter((item) => !item.completed).length;
  const warning = unfinishedCount > 0
    ? `\n이 중 ${unfinishedCount}개는 완료 체크하지 않은 일정입니다.`
    : "";
  if (!window.confirm(`종료 시각이 지난 일정 ${expired.length}개를 모두 삭제할까요?${warning}\n삭제한 일정은 백업 파일이 없으면 복구할 수 없습니다.`)) return;

  try {
    const expiredIds = new Set(expired.map((item) => item.id));
    const remaining = state.schedules.filter((item) => !expiredIds.has(item.id));
    await replaceSchedulesInDb(remaining);
    await reloadSchedules();
    announceDataChange();
    renderAll();
    showToast(`끝난 일정 ${expired.length}개를 정리했습니다.`, "success");
  } catch (error) {
    console.error("끝난 일정 정리 실패", error);
    showToast("끝난 일정을 정리하지 못했습니다.", "error");
  }
}

async function clearCompletedSchedules() {
  const completed = state.schedules.filter((item) => item.completed);
  if (!completed.length) {
    showToast("정리할 완료 일정이 없습니다.");
    return;
  }
  if (!window.confirm(`완료 일정 ${completed.length}개를 모두 삭제할까요?`)) return;

  try {
    const remaining = state.schedules.filter((item) => !item.completed);
    await replaceSchedulesInDb(remaining);
    await reloadSchedules();
    announceDataChange();
    renderAll();
    showToast("완료 일정을 정리했습니다.", "success");
  } catch (error) {
    console.error("완료 일정 정리 실패", error);
    showToast("완료 일정을 정리하지 못했습니다.", "error");
  }
}

function exportSchedules() {
  const payload = {
    app: "지금일정",
    formatVersion: 2,
    exportedAt: new Date().toISOString(),
    schedules: state.schedules
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `지금일정-백업-${formatDateForFilename(new Date())}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  showToast(`일정 ${state.schedules.length}개를 내보냈습니다.`, "success");
}

async function importSchedules(event) {
  const input = event.target;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    showToast("가져오기 파일은 5MB 이하여야 합니다.", "error");
    return;
  }

  try {
    const parsed = JSON.parse(await file.text());
    const rawSchedules = Array.isArray(parsed) ? parsed : parsed?.schedules;
    const imported = sanitizeSchedules(rawSchedules);
    if (!imported.length) throw new Error("가져올 수 있는 일정이 없습니다.");

    const merged = new Map(state.schedules.map((item) => [item.id, item]));
    for (const item of imported) merged.set(item.id, item);
    const result = [...merged.values()].sort(compareSchedules);

    if (!window.confirm(`유효한 일정 ${imported.length}개를 현재 일정과 병합할까요? 같은 ID의 일정은 백업 내용으로 교체됩니다.`)) return;
    await replaceSchedulesInDb(result);
    await reloadSchedules();
    announceDataChange();
    renderAll();
    showToast(`일정 ${imported.length}개를 가져왔습니다.`, "success");
  } catch (error) {
    console.error("일정 가져오기 실패", error);
    showToast(error instanceof Error ? error.message : "일정 파일을 읽지 못했습니다.", "error", 6000);
  }
}

async function requestNotificationPermission() {
  if (!("Notification" in window)) {
    showToast("이 브라우저는 시스템 알림을 지원하지 않습니다.", "error");
    return;
  }

  try {
    const permission = await Notification.requestPermission();
    refreshNotificationButton();
    if (permission === "granted") {
      showToast("일정 알림을 사용할 수 있습니다.", "success");
      await showSystemNotification("지금일정 알림 설정 완료", "예정된 일정의 알림 시각이 되면 알려드립니다.", "notification-test");
    } else if (permission === "denied") {
      showToast("알림이 차단됐습니다. 브라우저 사이트 설정에서 다시 허용할 수 있습니다.", "error", 6000);
    }
  } catch (error) {
    console.error("알림 권한 요청 실패", error);
    showToast("알림 권한을 요청하지 못했습니다.", "error");
  }
}

function refreshNotificationButton() {
  if (!("Notification" in window)) {
    el.notificationButton.textContent = "알림 미지원";
    el.notificationButton.disabled = true;
    return;
  }
  if (Notification.permission === "granted") {
    el.notificationButton.textContent = "알림 켜짐";
  } else if (Notification.permission === "denied") {
    el.notificationButton.textContent = "알림 차단됨";
  } else {
    el.notificationButton.textContent = "알림 설정";
  }
}

async function checkScheduleNotifications() {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const now = Date.now();
  const notified = readNotifiedMap();
  let changed = false;

  for (const item of state.schedules) {
    if (item.completed) continue;
    const startMs = new Date(item.start).getTime();
    const notifyAt = startMs - item.reminderMinutes * 60000;
    const finalWindow = notifyAt + 5 * 60000;
    const key = `${item.id}:${item.start}`;

    if (now >= notifyAt && now <= finalWindow && !notified[key]) {
      const remainingMinutes = Math.max(0, Math.ceil((startMs - now) / 60000));
      const title = remainingMinutes > 0 ? `${remainingMinutes}분 후 일정` : "일정 시작";
      const details = [item.title, item.location].filter(Boolean).join(" · ");
      try {
        await showSystemNotification(title, details, `schedule-${item.id}`);
        notified[key] = now;
        changed = true;
      } catch (error) {
        console.error("일정 알림 표시 실패", error);
      }
    }
  }

  const cutoff = now - 30 * 86400000;
  for (const [key, timestamp] of Object.entries(notified)) {
    if (!Number.isFinite(timestamp) || timestamp < cutoff) {
      delete notified[key];
      changed = true;
    }
  }
  if (changed) writeNotifiedMap(notified);
}

async function showSystemNotification(title, body, tag) {
  const options = {
    body,
    tag,
    icon: "./icon.svg",
    badge: "./icon.svg",
    renotify: false
  };

  const registration = state.serviceWorkerRegistration || await navigator.serviceWorker?.getRegistration?.();
  if (registration?.showNotification) {
    await registration.showNotification(title, options);
    return;
  }
  new Notification(title, options);
}

function readNotifiedMap() {
  try {
    const parsed = JSON.parse(localStorage.getItem(NOTIFIED_KEY) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeNotifiedMap(value) {
  try {
    localStorage.setItem(NOTIFIED_KEY, JSON.stringify(value));
  } catch (error) {
    console.warn("알림 기록 저장 실패", error);
  }
}

function applySavedTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch (error) {
    console.warn("테마 설정을 읽지 못했습니다.", error);
  }
  const preferredDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  const theme = saved === "dark" || saved === "light" ? saved : preferredDark ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch (error) {
    console.warn("테마 설정을 저장하지 못했습니다.", error);
  }
}

function sanitizeSchedules(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of value.slice(0, 10000)) {
    const schedule = sanitizeSchedule(raw);
    if (!schedule || seen.has(schedule.id)) continue;
    seen.add(schedule.id);
    result.push(schedule);
  }
  return result;
}

function sanitizeSchedule(raw) {
  if (!raw || typeof raw !== "object") return null;
  const title = String(raw.title || "").trim().slice(0, 80);
  const start = new Date(raw.start);
  const end = new Date(raw.end);
  if (!title || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return null;

  const reminder = Number(raw.reminderMinutes);
  return {
    id: String(raw.id || createId()).slice(0, 100),
    title,
    start: start.toISOString(),
    end: end.toISOString(),
    category: CATEGORY_VALUES.has(raw.category) ? raw.category : "other",
    priority: PRIORITY_VALUES.has(raw.priority) ? raw.priority : "normal",
    reminderMinutes: ALLOWED_REMINDERS.includes(reminder) ? reminder : 10,
    location: String(raw.location || "").trim().slice(0, 100),
    memo: String(raw.memo || "").trim().slice(0, 500),
    completed: Boolean(raw.completed),
    createdAt: validIsoOrNow(raw.createdAt),
    updatedAt: validIsoOrNow(raw.updatedAt)
  };
}

function validIsoOrNow(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function compareSchedules(a, b) {
  if (a.completed !== b.completed) return a.completed ? 1 : -1;
  const startDiff = new Date(a.start) - new Date(b.start);
  if (startDiff) return startDiff;
  return new Date(a.end) - new Date(b.end);
}

function formatScheduleRange(item) {
  const start = new Date(item.start);
  const end = new Date(item.end);
  const sameDay = start.toDateString() === end.toDateString();
  const startText = new Intl.DateTimeFormat("ko-KR", {
    month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false
  }).format(start);
  const endText = new Intl.DateTimeFormat("ko-KR", sameDay
    ? { hour: "2-digit", minute: "2-digit", hour12: false }
    : { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }
  ).format(end);
  return `${startText} ~ ${endText}`;
}

function formatReminder(minutes) {
  if (minutes === 0) return "시작 시각";
  if (minutes === 60) return "1시간 전";
  if (minutes === 1440) return "1일 전";
  return `${minutes}분 전`;
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}일 ${hours}시간 ${minutes}분`;
  if (hours > 0) return `${hours}시간 ${minutes}분 ${seconds}초`;
  return `${minutes}분 ${seconds}초`;
}

function formatShortDate(date) {
  return new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric", weekday: "short" }).format(date);
}

function parseDateOnly(value) {
  const [year, month, day] = String(value).split("-").map(Number);
  return new Date(year, month - 1, day);
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function roundUpToNextHalfHour(date) {
  const result = new Date(date);
  result.setSeconds(0, 0);
  const minutes = result.getMinutes();
  result.setMinutes(minutes < 30 ? 30 : 60);
  return result;
}

function toDateTimeLocal(date) {
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatDateForFilename(date) {
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function createId() {
  return crypto.randomUUID?.() || `schedule-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;"
  })[character]);
}

function openDialog(dialog) {
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

function clearFormErrors() {
  for (const error of document.querySelectorAll("[data-error-for]")) error.textContent = "";
}

function setFormError(inputId, message) {
  const error = document.querySelector(`[data-error-for="${inputId}"]`);
  if (error) error.textContent = message;
}

function setStatus(node, text, type) {
  node.textContent = text;
  node.classList.remove("status-good", "status-warn", "status-bad");
  if (type) node.classList.add(`status-${type}`);
}

function showToast(message, type = "", duration = 3500) {
  const toast = document.createElement("div");
  toast.className = `toast${type ? ` ${type}` : ""}`;
  toast.textContent = message;
  el.toastRegion.append(toast);
  window.setTimeout(() => toast.remove(), duration);
}
