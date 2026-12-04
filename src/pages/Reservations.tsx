import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useStore } from "../store";
import { Card, StatusBadge, Badge, NaverBadge } from "../components/ui";
import NaverSyncStatus, { useNaverReservationSync } from "../components/NaverSyncStatus";
import MonthlyReservationSummary from "../components/MonthlyReservationSummary";
import {
  Reservation, ResvStatus, RESV_STATUSES,
  TODAY_STR, DOW_KO, dowIndex, fmtDate,
} from "../data";
import {
  isNaverReservation as isNaver, naverDuplicateFlags, markNotDuplicate, duplicateReasonText,
} from "../lib/naverReservations";
import {
  buildCustomerIndex, customerHistory, historySummary, type CustomerHistory,
} from "../lib/customerHistory";

/** 네이버가 바꾸면 다시 덮어쓰는 칸. 직원이 고친 값은 네이버가 그 칸을 바꿀 때까지 남는다. */
const NAVER_OWNED_NOTE =
  "네이버 예약입니다. 날짜·시간·인원·이름·연락처·요청사항은 네이버에서 바뀌면 그 값으로 다시 바뀝니다. "
  + "좌석·메모·상태는 여기서 정한 대로 둡니다. 네이버에서 취소되면 이 예약은 지워집니다"
  + "(방문완료·노쇼로 마감한 예약은 남깁니다).";

/**
 * 지우기 전에 한 번 더 말한다. 동기화는 직원이 지운 네이버 예약을 **되살리지 않는다** —
 * 네이버에서 바뀌어도 다시 안 들어온다. 실수로 지우면 손님은 오는데 화면에는 없다.
 */
const NAVER_DELETE_NOTE = "\n네이버 예약은 여기서 지우면 네이버에서 바뀌어도 다시 들어오지 않습니다.";

/** 「18:30 김하늘 2명」 — 겹쳐 보이는 예약을 짧게 가리킬 때. */
const shortLabel = (r: Reservation) => `${r.time} ${r.name} ${r.people}명`;

/**
 * 이름 옆 손님 이력 꼬리표 — 단골(다녀감 3번 이상)·노쇼 이력. 이력이 없거나 둘 다 아니면 안 그린다.
 * 자세한 숫자는 상세의 「손님 이력」 줄에 있다(src/lib/customerHistory.ts).
 */
function HistoryBadges({ history }: { history: CustomerHistory | null }) {
  if (!history) return null;
  return (
    <>
      {history.regular && <Badge tone="blue">단골 {history.visits}</Badge>}
      {history.noShows > 0 && <Badge tone="red">노쇼 {history.noShows}</Badge>}
    </>
  );
}

/** 상세의 「손님 이력」 줄 — 번호를 못 읽으면 줄을 안 그리고, 다른 예약이 없으면 «처음 오시는 손님» */
function HistoryLine({ history, phone }: { history: CustomerHistory | null; phone: string }) {
  if (!history && !/\d{8,}/.test(phone.replace(/\D/g, ""))) return null;
  return (
    <div className="detail-line">
      <span className="k">손님 이력</span>
      <span className={`v resv-history ${history && history.noShows > 0 ? "noshow" : ""}`}>
        {history ? historySummary(history, TODAY_STR) : "처음 오시는 손님"}
      </span>
    </div>
  );
}

/** ISO 시각 → 「10/27 14:03」 (한국 시각) */
function alimtalkWhen(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${Number(parts.month)}/${Number(parts.day)} ${parts.hour}:${parts.minute}`;
}

/**
 * 「예약 확정 안내」 알림톡이 갔는가 — 하늘땅에서 넣은 예약이 확정이 될 때 한 번 오너비스타가 보낸다
 * (functions/reservationAlimtalk.js). 결과가 없는 예약(네이버 예약·확정 전·이 기능 전에 넣은 것)은 줄을 안 그린다.
 */
function AlimtalkLine({ r }: { r: Reservation }) {
  const result = r.alimtalk;
  if (!result) return null;
  const when = alimtalkWhen(result.at);
  const text = result.status === "sent"
    ? `오너비스타로 보냄${when ? ` · ${when}` : ""}`
    : `${result.status === "failed" ? "못 보냄" : "안 보냄"} — ${result.message ?? "까닭을 모릅니다"}`;
  return (
    <div className="detail-line">
      <span className="k">확정 알림톡</span>
      <span className={`v resv-alimtalk ${result.status}`}>{text}</span>
    </div>
  );
}

/**
 * 오너비스타에서 예약을 가져오는 네이버 매장을 바꾸기 전에 옮겨 온 예약인가.
 *
 * 매장을 바꾸면 예전 매장 예약은 피드에서 사라질 뿐 **지우지 않는다** — 사라짐은 지울
 * 이유가 아니다. 대신 여기서 가려 보이고, 직원이 확인하고 지운다. 지금 매장을 모르면
 * (동기화 상태를 못 읽었으면) 아무것도 표시하지 않는다.
 */
const isFromOtherStore = (r: Reservation, currentBusinessId: string | null) =>
  isNaver(r) && Boolean(currentBusinessId) && Boolean(r.naver?.businessId) && r.naver?.businessId !== currentBusinessId;

/**
 * 네이버 표시. 「중복 확인 필요」는 네이버 예약과, 그것과 겹쳐 보이는 **손 예약 쪽에도** 단다 —
 * 같은 날 목록에서 둘 다 눈에 띄어야 사람이 고른다.
 */
function NaverBadges({ r, duplicateWith, otherStore }: { r: Reservation; duplicateWith: Reservation[]; otherStore: boolean }) {
  const naver = isNaver(r);
  if (!naver && duplicateWith.length === 0) return null;
  const others = duplicateWith.map(shortLabel).join(", ");
  return (
    <>
      {naver && <NaverBadge title={`네이버 예약번호 ${r.naver?.bookingId}`} />}
      {naver && otherStore && (
        <span
          className="badge naver dup"
          title={`오너비스타에서 예약을 가져오는 매장을 바꾸기 전에 옮겨 온 예약입니다(매장 번호 ${r.naver?.businessId}). 네이버에서 더는 바뀌지 않으니 확인 후 지워 주세요.`}
        >
          예전 매장
        </span>
      )}
      {duplicateWith.length > 0 && (
        <span
          className="badge naver dup"
          title={naver
            ? `같은 날 직접 적은 예약(${others})과 같은 손님일 수 있습니다. 같은 예약이면 직접 적은 쪽을 지워 주세요 — 네이버 쪽은 네이버가 바뀔 때 함께 바뀝니다.`
            : `같은 날 네이버 예약(${others})과 같은 손님일 수 있습니다. 같은 예약이면 이 예약을 지워 주세요.`}
        >
          중복 확인 필요
        </span>
      )}
    </>
  );
}

type Filter = "전체" | "점심" | "저녁" | "주의";
type TimePeriod = "AM" | "PM";

const QUICK_STATUS: { s: ResvStatus; cls: string; ic: string }[] = [
  { s: "방문완료", cls: "btn-primary", ic: "✓" },
  { s: "노쇼", cls: "btn-outline", ic: "!" },
];

const ACTIVE_STATUSES = RESV_STATUSES.filter((status) => status !== "취소");

const EMPTY_FORM: Omit<Reservation, "id"> = {
  date: TODAY_STR,
  time: "18:00",
  name: "",
  phone: "",
  people: 2,
  seat: "",
  status: "예약확정",
  writer: "직원",
  createdAt: "",
};

function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function splitTime(time: string): { period: TimePeriod; clock: string } {
  const [hh = "18", mm = "00"] = time.split(":");
  const hour = Number(hh);
  const period: TimePeriod = hour < 12 ? "AM" : "PM";
  const displayHour = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
  return { period, clock: `${displayHour}:${mm.padStart(2, "0")}` };
}

function to24Hour(period: TimePeriod, raw: string): string | null {
  const compact = raw.trim().replace(/[.\s]/g, ":");
  const match = compact.match(/^(\d{1,2})(?::?(\d{2}))?$/);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? "00");
  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
  if (period === "AM" && hour === 12) hour = 0;
  if (period === "PM" && hour < 12) hour += 12;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseLocalDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return parseLocalDate(TODAY_STR);
  return new Date(year, month - 1, day);
}

function addDays(value: string, amount: number): string {
  const date = parseLocalDate(value);
  date.setDate(date.getDate() + amount);
  return fmtDate(date);
}

/** 이 시각 전은 점심, 이후는 저녁 — 대시보드·월별 집계·근무표와 같은 경계(브레이크 15:00) */
const DINNER_FROM = "15:00";

type DayTally = { teams: number; people: number };

/** 오는 손님만 센다 — 취소·노쇼는 뺀다(「전체 예약」 건수와 같은 기준). */
const isComing = (r: Reservation) => r.status !== "취소" && r.status !== "노쇼";

function tally(list: readonly Reservation[]): DayTally {
  const coming = list.filter(isComing);
  return {
    teams: coming.length,
    people: coming.reduce((sum, r) => sum + (Number(r.people) || 0), 0),
  };
}

/** 「2026-06-12 10:20」 → 「6/12 10:20」 */
function shortStamp(value: string): string {
  const match = value.match(/^\d{4}-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/);
  return match ? `${Number(match[1])}/${Number(match[2])} ${match[3]}` : value;
}

/**
 * 날짜 띠에 늘어놓을 날 — 오늘 사흘 전부터 31일. 달력으로 그 밖의 날을 고르면 그날 사흘 전부터
 * 다시 잡는다. 고를 때마다 띠가 다시 잡히면 손가락 밑에서 칸이 움직이므로, 띠 안의 날을 누르는 동안은
 * 그대로 둔다.
 */
const STRIP_BEFORE = 3;
const STRIP_DAYS = 31;

function stripDates(selected: string): string[] {
  const todayStart = addDays(TODAY_STR, -STRIP_BEFORE);
  const todayEnd = addDays(todayStart, STRIP_DAYS - 1);
  const start = selected >= todayStart && selected <= todayEnd
    ? todayStart
    : addDays(selected, -STRIP_BEFORE);
  return Array.from({ length: STRIP_DAYS }, (_, index) => addDays(start, index));
}

/** 「12월 4일 금요일」 */
function longDateLabel(value: string): string {
  const date = parseLocalDate(value);
  return `${date.getMonth() + 1}월 ${date.getDate()}일 ${DOW_KO[dowIndex(date)]}요일`;
}

/**
 * 날짜 띠 — 날마다 몇 팀인지 한눈에. 고른 날은 까맣게, 일요일은 빨갛게·토요일은 파랗게.
 * 예약 화면을 열자마자 「이번 주 어느 날이 붐비나」가 보이게 한다.
 */
function DateStrip({
  selected, counts, onSelect,
}: {
  selected: string;
  counts: ReadonlyMap<string, DayTally>;
  onSelect: (date: string) => void;
}) {
  const dates = useMemo(() => stripDates(selected), [selected]);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = scroller.current;
    const chip = box?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!box || !chip) return;
    // 고른 날을 가운데로. scrollIntoView 는 화면 전체를 세로로도 밀어서 쓰지 않는다.
    box.scrollTo({
      left: chip.offsetLeft - (box.clientWidth - chip.offsetWidth) / 2,
      behavior: "smooth",
    });
  }, [selected, dates]);
  return (
    <div className="resv-strip" ref={scroller} role="group" aria-label="날짜 고르기">
      {dates.map((date, index) => {
        const day = parseLocalDate(date);
        const dow = dowIndex(day);
        const count = counts.get(date);
        const teams = count?.teams ?? 0;
        const isToday = date === TODAY_STR;
        const showMonth = index === 0 || day.getDate() === 1;
        const classes = [
          "resv-strip-day",
          date === selected && "on",
          isToday && "today",
          dow === 6 && "sun",
          dow === 5 && "sat",
        ].filter(Boolean).join(" ");
        return (
          <button
            key={date}
            type="button"
            className={classes}
            aria-pressed={date === selected}
            aria-label={`${longDateLabel(date)}${isToday ? " 오늘" : ""} ${teams}팀`}
            onClick={() => onSelect(date)}
          >
            <span className="dow">{isToday ? "오늘" : showMonth ? `${day.getMonth() + 1}월` : DOW_KO[dow]}</span>
            <span className="day">{day.getDate()}</span>
            <span className={`cnt${teams === 0 ? " none" : ""}`}>{teams > 0 ? `${teams}팀` : "·"}</span>
          </button>
        );
      })}
    </div>
  );
}

function PhoneIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path
        fill="currentColor"
        d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.6a1 1 0 0 1-.25 1z"
      />
    </svg>
  );
}

export default function Reservations() {
  const {
    reservations, upsertReservation, deleteReservation, deleteReservations,
    showToast, mode, profile, currentEmployee, canAccess,
  } = useStore();
  const writerName =
    mode === "live" ? profile?.name ?? "직원" : currentEmployee?.name ?? "직원";
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("전체");
  // 대시보드 「전체 보기」는 ?date=YYYY-MM-DD 로 보던 날을 넘겨 준다
  const [searchParams] = useSearchParams();
  const [selectedDate, setSelectedDate] = useState(() => {
    const fromLink = searchParams.get("date") ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(fromLink) ? fromLink : TODAY_STR;
  });
  const [selId, setSelId] = useState<number | null>(null);
  const [memo, setMemo] = useState("");
  const [openId, setOpenId] = useState<number | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const initialTime = splitTime(EMPTY_FORM.time);
  const [formPeriod, setFormPeriod] = useState<TimePeriod>(initialTime.period);
  const [formClock, setFormClock] = useState(initialTime.clock);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [showMonthly, setShowMonthly] = useState(false);
  // 휴대폰에서는 평소에 체크칸을 숨긴다. 「선택」을 눌러야 나타난다 — 카드마다 체크칸·수정 줄이 붙으면
  // 예약 하나가 화면의 반을 먹는다.
  const [selectMode, setSelectMode] = useState(false);

  const dayReservations = reservations.filter((r) => r.date === selectedDate && r.status !== "취소");
  const duplicateFlags = naverDuplicateFlags(dayReservations);
  const duplicateWith = (r: Reservation) =>
    duplicateFlags.byNaver.get(r.id) ?? duplicateFlags.byManual.get(r.id) ?? [];
  const naverSync = useNaverReservationSync();
  const currentNaverBusinessId = naverSync?.businessId ?? null;
  // 손님 이력은 날짜와 상관없이 예약 전체에서 같은 번호를 찾는다
  const customerIndex = useMemo(() => buildCustomerIndex(reservations), [reservations]);
  const historyOf = (r: Reservation) => customerHistory(customerIndex, r.phone, TODAY_STR, r.id);
  const formHistory = customerHistory(customerIndex, form.phone, TODAY_STR, editingId ?? undefined);
  const list = useMemo(() => {
    let l = [...dayReservations].sort((a, b) => a.time.localeCompare(b.time));
    const q = query.trim();
    if (q) l = l.filter((r) => r.name.includes(q) || r.phone.includes(q));
    if (filter === "점심") l = l.filter((r) => r.time < DINNER_FROM);
    if (filter === "저녁") l = l.filter((r) => r.time >= DINNER_FROM);
    if (filter === "주의") {
      l = l.filter((r) => r.status === "확인전화필요" || r.status === "단체" || r.people >= 6);
    }
    return l;
  }, [dayReservations, query, filter]);

  const sel = reservations.find((r) => r.id === selId) ?? null;
  const visibleIds = list.map((r) => r.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));
  const selectedReservations = reservations.filter((r) => selectedIds.includes(r.id));
  const selectedDateLabel = useMemo(() => longDateLabel(selectedDate), [selectedDate]);

  /** 날짜 띠의 「N팀」 — 예약 전체에서 날마다 센다. */
  const countsByDate = useMemo(() => {
    const map = new Map<string, DayTally>();
    reservations.forEach((r) => {
      if (!isComing(r)) return;
      const current = map.get(r.date) ?? { teams: 0, people: 0 };
      current.teams += 1;
      current.people += Number(r.people) || 0;
      map.set(r.date, current);
    });
    return map;
  }, [reservations]);
  const dayTally = tally(dayReservations);
  const lunchTally = tally(dayReservations.filter((r) => r.time < DINNER_FROM));
  const dinnerTally = tally(dayReservations.filter((r) => r.time >= DINNER_FROM));

  const stats = useMemo(() => ({
    total: dayReservations.filter((r) => r.status !== "취소" && r.status !== "노쇼").length,
    done: dayReservations.filter((r) => r.status === "방문완료").length,
    call: dayReservations.filter((r) => r.status === "확인전화필요").length,
    bad: dayReservations.filter((r) => r.status === "노쇼").length,
  }), [dayReservations]);

  const isWarn = (r: Reservation) =>
    r.status === "확인전화필요" || r.status === "단체" || r.people >= 6;

  const select = (r: Reservation) => {
    setSelId(r.id);
    setMemo(r.memo ?? "");
  };

  const changeSelectedDate = (nextDate: string) => {
    if (!nextDate) return;
    setSelectedDate(nextDate);
    setSelectedIds([]);
    setSelId(null);
    setMemo("");
    setOpenId(null);
  };

  const toggleSelectMode = () => {
    setSelectMode((on) => {
      if (on) setSelectedIds([]);
      return !on;
    });
    setOpenId(null);
  };

  const closeForm = () => {
    setShowForm(false);
    setEditingId(null);
  };

  const toggleSelected = (id: number) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      if (allVisibleSelected) return prev.filter((id) => !visibleIds.includes(id));
      return Array.from(new Set([...prev, ...visibleIds]));
    });
  };

  const resetForm = () => {
    const next = { ...EMPTY_FORM, date: selectedDate, writer: writerName, createdAt: nowStamp() };
    const parsed = splitTime(next.time);
    setEditingId(null);
    setForm(next);
    setFormPeriod(parsed.period);
    setFormClock(parsed.clock);
  };

  const openCreateForm = () => {
    resetForm();
    setShowForm(true);
  };

  const openEditForm = (r: Reservation) => {
    const parsed = splitTime(r.time);
    setEditingId(r.id);
    setForm({ ...r });
    setFormPeriod(parsed.period);
    setFormClock(parsed.clock);
    setShowForm(true);
  };

  const editSelected = () => {
    if (selectedReservations.length !== 1) {
      showToast("수정할 예약을 1건만 선택해주세요");
      return;
    }
    openEditForm(selectedReservations[0]);
  };

  const changeStatus = (r: Reservation, status: ResvStatus) => {
    if (status === "취소") {
      deleteOneReservation(r);
      return;
    }
    upsertReservation({ ...r, status });
    showToast(`'${r.name}' 예약을 ${status} 처리했습니다`);
  };

  const bulkStatus = (status: ResvStatus) => {
    if (selectedReservations.length === 0) {
      showToast("처리할 예약을 선택해주세요");
      return;
    }
    selectedReservations.forEach((r) => upsertReservation({ ...r, status }));
    showToast(`${selectedReservations.length}건을 ${status} 처리했습니다`);
  };

  const deleteOneReservation = (r: Reservation) => {
    const ok = window.confirm(
      `${r.time} ${r.name} 예약을 삭제할까요?\n삭제하면 예약 목록에 표시되지 않습니다.${isNaver(r) ? NAVER_DELETE_NOTE : ""}`
    );
    if (!ok) return;
    deleteReservation(r.id);
    setSelectedIds((prev) => prev.filter((id) => id !== r.id));
    if (selId === r.id) {
      setSelId(null);
      setMemo("");
    }
    if (openId === r.id) setOpenId(null);
    showToast(`'${r.name}' 예약을 삭제했습니다`);
  };

  const deleteSelectedReservations = () => {
    if (selectedReservations.length === 0) {
      showToast("삭제할 예약을 선택해주세요");
      return;
    }
    const names = selectedReservations
      .slice(0, 5)
      .map((r) => `${r.time} ${r.name}`)
      .join(", ");
    const suffix = selectedReservations.length > 5 ? ` 외 ${selectedReservations.length - 5}건` : "";
    const naverNote = selectedReservations.some(isNaver) ? NAVER_DELETE_NOTE : "";
    const ok = window.confirm(`${selectedReservations.length}건의 예약을 삭제할까요?\n${names}${suffix}\n삭제하면 예약 목록에 표시되지 않습니다.${naverNote}`);
    if (!ok) return;
    const ids = selectedReservations.map((r) => r.id);
    deleteReservations(ids);
    if (selId !== null && ids.includes(selId)) {
      setSelId(null);
      setMemo("");
    }
    if (openId !== null && ids.includes(openId)) setOpenId(null);
    setSelectedIds([]);
    showToast(`${ids.length}건의 예약을 삭제했습니다`);
  };

  const saveMemo = (r: Reservation) => {
    upsertReservation({ ...r, memo });
    showToast("메모가 저장되었습니다");
  };

  /**
   * 「다른 예약입니다」. 네이버 예약 쪽에 그 손 예약과는 다른 예약이라고 적는다 — 손 예약은
   * 안 건드린다. 손 예약에서 누르면 그것을 가리키는 네이버 예약들에 적는다.
   */
  const dismissDuplicate = (r: Reservation) => {
    const pairs = isNaver(r)
      ? [{ target: r, manualIds: (duplicateFlags.byNaver.get(r.id) ?? []).map((m) => m.id) }]
      : (duplicateFlags.byManual.get(r.id) ?? []).map((n) => ({ target: n, manualIds: [r.id] }));
    if (pairs.length === 0) return;
    pairs.forEach(({ target, manualIds }) => upsertReservation(markNotDuplicate(target, manualIds)));
    showToast("다른 예약으로 표시했습니다");
  };

  const submitForm = () => {
    const time = to24Hour(formPeriod, formClock);
    if (!form.name.trim() || !form.phone.trim()) {
      showToast("예약자명과 연락처를 입력해주세요");
      return;
    }
    if (!time) {
      showToast("예약 시간을 예: 7:30 형식으로 입력해주세요");
      return;
    }
    const next: Reservation = {
      ...form,
      id: editingId ?? Date.now(),
      date: form.date || selectedDate,
      time,
      name: form.name.trim(),
      phone: form.phone.trim(),
      seat: form.seat.trim(),
      writer: form.writer || writerName,
      createdAt: form.createdAt || nowStamp(),
      status: form.people >= 8 && form.status === "예약확정" ? "단체" : form.status,
    };
    upsertReservation(next);
    setShowForm(false);
    setEditingId(null);
    setForm(EMPTY_FORM);
    setSelectedIds((prev) => prev.filter((id) => id !== next.id));
    showToast(editingId ? "예약을 수정했습니다" : "예약을 등록했습니다");
  };

  const lunchItems = list.filter((r) => r.time < DINNER_FROM);
  const dinnerItems = list.filter((r) => r.time >= DINNER_FROM);

  /**
   * 휴대폰 예약 카드. 시간·이름·인원이 먼저 읽히고, 요청사항은 노란 칸에, 누가 언제 받았는지는 맨 아래.
   * 전화는 오른쪽 버튼 하나로 바로 건다. 누르면 펼쳐서 상태 처리·메모·삭제.
   */
  const renderCard = (r: Reservation) => {
    const open = openId === r.id;
    const naver = isNaver(r);
    const picked = selectedIds.includes(r.id);
    const menu = r.naver?.menu?.trim();
    const dial = r.phone.replace(/[^\d+]/g, "");
    const footer = [r.writer, r.createdAt && `${shortStamp(r.createdAt)} 접수`].filter(Boolean).join(" · ");
    const classes = [
      "resv-item",
      naver && "naver",
      isWarn(r) && "warn",
      r.status === "방문완료" && "done",
      r.status === "노쇼" && "noshow",
      picked && "picked",
    ].filter(Boolean).join(" ");
    return (
      <article key={r.id} className={classes}>
        <div className="resv-item-row">
          {selectMode && (
            <label className="resv-item-check">
              <input
                type="checkbox"
                checked={picked}
                onChange={() => toggleSelected(r.id)}
                aria-label={`${shortLabel(r)} 선택`}
              />
            </label>
          )}
          <button
            type="button"
            className="resv-item-main"
            aria-expanded={selectMode ? undefined : open}
            onClick={() => (selectMode ? toggleSelected(r.id) : setOpenId(open ? null : r.id))}
          >
            <span className="resv-item-time">{r.time}</span>
            <span className="resv-item-body">
              {/* 이름·인원·좌석·꼬리표를 한 줄에 — 넘치면 다음 줄로. 줄 하나가 곧 카드 높이다. */}
              <span className="resv-item-title">
                <span className="resv-item-name">{r.name}</span>
                <span className="resv-item-party">{r.people}명</span>
                {r.seat && <span className="resv-item-seat">{r.seat}</span>}
                <NaverBadges r={r} duplicateWith={duplicateWith(r)} otherStore={isFromOtherStore(r, currentNaverBusinessId)} />
                <HistoryBadges history={historyOf(r)} />
                {/* 예약확정은 거의 모든 예약이라 따로 적지 않는다 — 다른 상태만 눈에 띄게 */}
                {r.status !== "예약확정" && <StatusBadge status={r.status} />}
              </span>
              {menu && <span className="resv-item-menu">{menu}</span>}
              {r.request && <span className="resv-item-request">{r.request}</span>}
              {r.memo && <span className="resv-item-memo">메모 · {r.memo}</span>}
              {footer && <span className="resv-item-foot">{footer}</span>}
            </span>
          </button>
          {dial && !selectMode && (
            <a className="resv-item-call" href={`tel:${dial}`} aria-label={`${r.name}님께 전화 걸기 (${r.phone})`}>
              <PhoneIcon />
            </a>
          )}
        </div>
        {open && !selectMode && (
          <div className="resv-card-body">
                <div className="detail-line">
                  <span className="k">연락처</span>
                  <a className="v" href={`tel:${r.phone}`} style={{ color: "var(--green-700)" }}>☎ {r.phone}</a>
                </div>
                <div className="detail-line"><span className="k">요청사항</span><span className="v">{r.request ?? "-"}</span></div>
                <div className="detail-line"><span className="k">작성자</span><span className="v">{r.writer}</span></div>
                <HistoryLine history={historyOf(r)} phone={r.phone} />
                <AlimtalkLine r={r} />
                {duplicateWith(r).length > 0 && (
                  <div className="detail-line">
                    <span className="k">중복 확인</span>
                    <span className="v naver-text">
                      {isNaver(r) ? "직접 적은 예약" : "네이버 예약"}({duplicateWith(r).map(shortLabel).join(", ")})과 같은 손님일 수
                      있습니다. 같은 예약이면 직접 적은 쪽을 지워 주세요.
                      <button className="btn btn-outline btn-sm" style={{ marginLeft: 6 }} onClick={() => dismissDuplicate(r)}>
                        다른 예약입니다
                      </button>
                    </span>
                  </div>
                )}
            <div className="resv-actions resv-item-actions">
              {QUICK_STATUS.map((q) => (
                <button key={q.s} className={`btn ${q.cls}`} onClick={() => changeStatus(r, q.s)}>
                  {q.ic} {q.s}
                </button>
              ))}
              <button className="btn btn-outline" onClick={() => openEditForm(r)}>✎ 수정</button>
              <button className="btn btn-danger" onClick={() => deleteOneReservation(r)}>× 삭제</button>
            </div>
            <textarea
              className="textarea" style={{ marginTop: 10, minHeight: 56 }}
              placeholder="메모 입력"
              defaultValue={r.memo}
              onBlur={(e) => {
                if (e.target.value !== (r.memo ?? "")) upsertReservation({ ...r, memo: e.target.value });
              }}
            />
          </div>
        )}
      </article>
    );
  };

  return (
    <>
      {/* 위쪽 조작부는 한 덩어리로 — 화면(.page)이 자식마다 띄우는 큰 간격을 여기서는 좁힌다 */}
      <div className="resv-top">
      <div className="resv-head">
        <div className="resv-head-date">
          <strong>{selectedDateLabel}</strong>
          {selectedDate === TODAY_STR && <span className="resv-today-tag">오늘</span>}
        </div>
        <div className="resv-head-actions">
          {selectedDate !== TODAY_STR && (
            <button type="button" className="btn btn-outline btn-sm" onClick={() => changeSelectedDate(TODAY_STR)}>
              오늘로
            </button>
          )}
          {/* 띠 밖의 날은 달력으로. 버튼 위에 날짜 칸을 투명하게 덮어 휴대폰 달력이 그대로 뜬다. */}
          <label className="btn btn-outline btn-sm resv-cal-btn">
            📅 달력
            <input
              type="date"
              value={selectedDate}
              aria-label="달력에서 날짜 고르기"
              onChange={(e) => changeSelectedDate(e.target.value)}
              onClick={(e) => {
                try { e.currentTarget.showPicker?.(); } catch { /* 지원하지 않는 브라우저는 기본 동작 */ }
              }}
            />
          </label>
        </div>
      </div>

      <DateStrip selected={selectedDate} counts={countsByDate} onSelect={changeSelectedDate} />

      <section className="resv-summary" aria-label="이날 예약 요약">
        <div className="resv-summary-main">
          <span className="resv-summary-total">
            {dayTally.teams}<small>팀</small>{dayTally.people}<small>명</small>
          </span>
          <span className="resv-summary-split">
            <span>☀ 점심 {lunchTally.teams}팀 {lunchTally.people}명</span>
            <span>☾ 저녁 {dinnerTally.teams}팀 {dinnerTally.people}명</span>
          </span>
        </div>
        {stats.done + stats.call + stats.bad > 0 && (
          <div className="resv-summary-status">
            {stats.call > 0 && <span className="badge amber">확인전화 필요 {stats.call}</span>}
            {stats.done > 0 && <span className="badge gray">방문완료 {stats.done}</span>}
            {stats.bad > 0 && <span className="badge red">노쇼 {stats.bad}</span>}
          </div>
        )}
      </section>

      <NaverSyncStatus state={naverSync} />

      {showMonthly && (
        <MonthlyReservationSummary
          reservations={reservations}
          today={TODAY_STR}
          includeList={canAccess("reservations")}
          onClose={() => setShowMonthly(false)}
          showToast={showToast}
        />
      )}

      <div className="resv-tools">
        <div className="search-wrap resv-search">
          <span className="search-ic">⌕</span>
          <input
            className="input"
            placeholder="이름·연락처 검색"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button
          type="button"
          className={`btn btn-outline month-resv-open${showMonthly ? " on" : ""}`}
          onClick={() => setShowMonthly((v) => !v)}
          aria-pressed={showMonthly}
        >
          📊 월별
        </button>
        <button
          type="button"
          className="btn btn-outline resv-select-toggle"
          onClick={toggleSelectMode}
          aria-pressed={selectMode}
        >
          {selectMode ? "선택 끝" : "선택"}
        </button>
        <button type="button" className="btn btn-primary resv-add-desktop" onClick={openCreateForm}>
          ＋ 예약 등록
        </button>
      </div>

      {showForm && (
        /* 휴대폰에서는 아래에서 올라오는 시트, 넓은 화면에서는 지금처럼 목록 위 카드 */
        <div
          className="resv-form-sheet"
          onClick={(e) => { if (e.target === e.currentTarget) closeForm(); }}
        >
          <div className="resv-form-sheet-inner" role="dialog" aria-modal="true" aria-label={editingId ? "예약 수정" : "새 예약 등록"}>
            <Card title={editingId ? "예약 수정" : "새 예약 등록"} icon="☎">
              {editingId !== null && isNaver(form) && (
                <div className="naver-note" style={{ marginTop: 0, marginBottom: 12 }}>
                  <span style={{ marginRight: 6 }}><NaverBadge /></span>
                  {NAVER_OWNED_NOTE}
                </div>
              )}
              <div className="grid grid-3" style={{ gap: 12 }}>
                <div>
                  <label className="field-label">예약자명 *</label>
                  <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="홍길동" />
                </div>
                <div>
                  <label className="field-label">연락처 *</label>
                  <input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="010-0000-0000" />
                  {/* 번호를 적으면 그 손님의 지난 예약 — 노쇼 이력이 있으면 빨갛게 */}
                  {formHistory ? (
                    <div className={`small field-hint resv-history ${formHistory.noShows > 0 ? "noshow" : ""}`}>
                      이 번호: {historySummary(formHistory, TODAY_STR)}{formHistory.regular ? " · 단골" : ""}
                    </div>
                  ) : form.phone.replace(/\D/g, "").length >= 10 ? (
                    <div className="small field-hint muted">처음 오시는 손님입니다</div>
                  ) : null}
                </div>
                <div>
                  <label className="field-label">예약일</label>
                  <input type="date" className="input" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
                </div>
              </div>

              <div className="grid grid-3" style={{ gap: 12, marginTop: 14 }}>
                <div>
                  <label className="field-label">오전/오후</label>
                  <div className="segmented">
                    <button className={formPeriod === "AM" ? "on" : ""} onClick={() => setFormPeriod("AM")}>오전</button>
                    <button className={formPeriod === "PM" ? "on" : ""} onClick={() => setFormPeriod("PM")}>오후</button>
                  </div>
                </div>
                <div>
                  <label className="field-label">시간 직접입력</label>
                  <input className="input" value={formClock} onChange={(e) => setFormClock(e.target.value)} placeholder="예: 7:30" inputMode="numeric" />
                </div>
                <div>
                  <label className="field-label">상태</label>
                  <select className="select" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as ResvStatus })}>
                    {ACTIVE_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
                  </select>
                </div>
              </div>

              <div className="grid grid-3" style={{ gap: 12, marginTop: 14 }}>
                <div>
                  <label className="field-label">인원</label>
                  <input className="input" type="number" min={1} value={form.people} onChange={(e) => setForm({ ...form, people: Number(e.target.value) })} />
                </div>
                <div>
                  <label className="field-label">좌석</label>
                  <input
                    className="input"
                    value={form.seat}
                    onChange={(e) => setForm({ ...form, seat: e.target.value })}
                    placeholder="예: 창가, 룸1, 12번 테이블"
                  />
                </div>
                <div>
                  <label className="field-label">작성자</label>
                  <input className="input" value={form.writer} onChange={(e) => setForm({ ...form, writer: e.target.value })} />
                </div>
              </div>

              <div style={{ marginTop: 14 }}>
                <label className="field-label">요청사항</label>
                <input className="input" value={form.request ?? ""} onChange={(e) => setForm({ ...form, request: e.target.value })} placeholder="유아의자, 창가 선호 등" />
              </div>
              <div style={{ marginTop: 14 }}>
                <label className="field-label">메모</label>
                <textarea className="textarea" value={form.memo ?? ""} onChange={(e) => setForm({ ...form, memo: e.target.value })} placeholder="내부 메모" />
              </div>
              <div className="row" style={{ marginTop: 16, justifyContent: "flex-end" }}>
                <button className="btn btn-outline" onClick={closeForm}>닫기</button>
                <button className="btn btn-primary" onClick={submitForm}>{editingId ? "수정 저장" : "예약 저장"}</button>
              </div>
            </Card>
          </div>
        </div>
      )}

      <div className="filter-chips">
        {(["전체", "점심", "저녁", "주의"] as Filter[]).map((f) => (
          <button key={f} className={`fchip ${filter === f ? "on" : ""}`} onClick={() => setFilter(f)}>
            {f}
            {f === "주의" && <span className="cnt">{dayReservations.filter(isWarn).length}</span>}
          </button>
        ))}
      </div>

      <div className={`bulk-bar${selectMode ? "" : " resv-bulk-idle"}`}>
        <label className="check-row">
          <input type="checkbox" checked={allVisibleSelected} onChange={toggleSelectAll} />
          <span>전체선택</span>
        </label>
        {selectedIds.length === 0 ? (
          <span className="muted small">예약을 선택하면 한번에 처리할 수 있습니다</span>
        ) : (
          <>
            <span className="bold small">{selectedIds.length}건 선택</span>
            <button className="btn btn-soft btn-sm" onClick={() => bulkStatus("방문완료")}>방문완료</button>
            <button className="btn btn-outline btn-sm" onClick={editSelected} disabled={selectedIds.length !== 1}>수정</button>
            <button className="btn btn-danger btn-sm" onClick={deleteSelectedReservations}>삭제</button>
            <button className="btn btn-outline btn-sm" onClick={() => setSelectedIds([])}>선택해제</button>
          </>
        )}
      </div>
      </div>

      <div className="grid grid-main-side resv-layout">
        <Card className="resv-table-card">
          <div className="table-wrap">
            <table className="table resv-table">
              <thead>
                <tr>
                  <th className="resv-col-check"></th>
                  <th>시간</th><th>예약자</th><th>연락처</th><th>인원</th><th>좌석</th><th>상태</th><th></th>
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.id} className={selId === r.id ? "sel" : ""} onClick={() => select(r)}>
                    <td className="resv-col-check" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={selectedIds.includes(r.id)} onChange={() => toggleSelected(r.id)} />
                    </td>
                    <td className="bold num">{r.time}</td>
                    <td className="bold resv-col-name" title={r.name}>
                      {r.name}{isWarn(r) && " !"}{" "}
                      <NaverBadges r={r} duplicateWith={duplicateWith(r)} otherStore={isFromOtherStore(r, currentNaverBusinessId)} />
                      <HistoryBadges history={historyOf(r)} />
                    </td>
                    <td className="muted num">{r.phone}</td>
                    <td className="num">{r.people}명</td>
                    <td className="resv-col-seat" title={r.seat}>{r.seat || <span className="muted">-</span>}</td>
                    <td><StatusBadge status={r.status} /></td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div className="row resv-row-actions">
                        <button className="btn btn-outline btn-sm" onClick={() => openEditForm(r)}>수정</button>
                        <button className="btn btn-danger btn-sm" onClick={() => deleteOneReservation(r)}>삭제</button>
                      </div>
                    </td>
                  </tr>
                ))}
                {list.length === 0 && (
                  <tr><td colSpan={8} className="muted" style={{ textAlign: "center", padding: 28 }}>조건에 맞는 예약이 없습니다</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <div className="stack resv-card-list">
          {([["점심", "☀", lunchItems], ["저녁", "☾", dinnerItems]] as const).map(([label, icon, items]) => {
            if (items.length === 0) return null;
            const sectionTally = tally(items);
            return (
              <section key={label} className="resv-section" aria-label={`${label} 예약`}>
                <h3 className="resv-section-head">
                  <span className="ic" aria-hidden="true">{icon}</span>
                  {label}
                  <span className="cnt">{sectionTally.teams}팀 {sectionTally.people}명</span>
                </h3>
                <div className="resv-section-list">
                  {items.map(renderCard)}
                </div>
              </section>
            );
          })}
          {list.length === 0 && (
            <div className="resv-empty">
              {dayReservations.length === 0 ? "이날은 예약이 없습니다" : "조건에 맞는 예약이 없습니다"}
            </div>
          )}
        </div>

        <div className="side-panel resv-side">
          {sel ? (
            <Card title={`${sel.time} · ${sel.name}`} action={<StatusBadge status={sel.status} />}>
              <div className="detail-line"><span className="k">연락처</span><span className="v">{sel.phone}</span></div>
              <HistoryLine history={historyOf(sel)} phone={sel.phone} />
              <div className="detail-line"><span className="k">인원</span><span className="v">{sel.people}명</span></div>
              <div className="detail-line"><span className="k">좌석</span><span className="v">{sel.seat}</span></div>
              <div className="detail-line"><span className="k">요청사항</span><span className="v">{sel.request ?? "-"}</span></div>
              <div className="detail-line"><span className="k">작성자</span><span className="v">{sel.writer}</span></div>
              <div className="detail-line"><span className="k">접수일시</span><span className="v small">{sel.createdAt}</span></div>
              <AlimtalkLine r={sel} />
              {isNaver(sel) && (
                <>
                  <div className="detail-line"><span className="k">네이버 번호</span><span className="v num">{sel.naver?.bookingId}</span></div>
                  {sel.naver?.menu && (
                    <div className="detail-line"><span className="k">네이버 메뉴</span><span className="v">{sel.naver.menu}</span></div>
                  )}
                  {isFromOtherStore(sel, currentNaverBusinessId) && (
                    <div className="detail-line">
                      <span className="k">네이버 매장</span>
                      <span className="v naver-text">
                        예전 매장({sel.naver?.businessId})에서 옮겨 온 예약입니다. 지금 가져오는 매장이 아니라 네이버에서
                        더는 바뀌지 않습니다. 확인 후 지워 주세요.
                      </span>
                    </div>
                  )}
                  {(sel.naver?.status === "cancelled" || sel.naver?.status === "cancelled_by_change") && (
                    <div className="detail-line">
                      <span className="k">네이버</span>
                      <span className="v naver-text">네이버에서는 취소됐습니다. {sel.status}로 마감한 기록이라 지우지 않고 남겨 두었습니다.</span>
                    </div>
                  )}
                  {sel.naver?.adopted && (
                    <div className="detail-line">
                      <span className="k">손 예약</span>
                      <span className="v naver-text">
                        직접 적어 둔 예약에 네이버 예약을 이었습니다(같은 날 연락처가 같았습니다). 시간·인원·이름·요청사항은
                        네이버 값으로 맞췄고 좌석·메모·상태는 그대로입니다. 네이버에서 취소되면 이 예약도 지워집니다.
                      </span>
                    </div>
                  )}
                  <div className="naver-note">{NAVER_OWNED_NOTE}</div>
                </>
              )}
              {duplicateWith(sel).length > 0 && (
                <>
                  <div className="detail-line">
                    <span className="k">중복 확인</span>
                    <span className="v naver-text">
                      {isNaver(sel) ? "같은 날 직접 적은 예약" : "같은 날 네이버 예약"}({duplicateWith(sel).map(shortLabel).join(", ")})과
                      같은 손님일 수 있습니다.
                      {isNaver(sel) && sel.naver?.duplicateOf?.length ? ` ${duplicateReasonText(sel.naver.duplicateReason) ?? ""}` : ""}
                    </span>
                  </div>
                  <div className="naver-note">
                    같은 예약이면 직접 적은 예약을 지워 주세요 — 좌석·메모가 있으면 네이버 예약에 옮겨 적고 지우면 됩니다.
                    네이버 예약은 네이버가 바뀔 때 함께 바뀝니다. 다른 손님이면 「다른 예약입니다」를 누르세요.
                  </div>
                  <button className="btn btn-outline btn-block" style={{ marginTop: 8 }} onClick={() => dismissDuplicate(sel)}>
                    다른 예약입니다
                  </button>
                </>
              )}

              <button className="btn btn-outline btn-block" style={{ marginTop: 12 }} onClick={() => openEditForm(sel)}>
                예약 수정
              </button>

              <label className="field-label" style={{ marginTop: 14 }}>상태 변경</label>
              <div className="chip-row">
                {ACTIVE_STATUSES.map((s) => (
                  <button key={s} className={`chip ${sel.status === s ? "on" : ""}`} style={{ padding: "6px 11px", fontSize: 12.5, minHeight: 32 }} onClick={() => changeStatus(sel, s)}>
                    {s}
                  </button>
                ))}
              </div>

              <button className="btn btn-danger btn-block" style={{ marginTop: 12 }} onClick={() => deleteOneReservation(sel)}>
                예약 삭제
              </button>

              <label className="field-label" style={{ marginTop: 14 }}>메모</label>
              <textarea className="textarea" value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="메모를 입력하세요" />
              <button className="btn btn-primary btn-block" style={{ marginTop: 10 }} onClick={() => saveMemo(sel)}>
                메모 저장
              </button>
            </Card>
          ) : (
            <Card>
              <div className="muted" style={{ textAlign: "center", padding: "34px 0" }}>
                목록에서 예약을 선택하면<br />상세 정보가 표시됩니다
              </div>
            </Card>
          )}
        </div>
      </div>

      {!showForm && !selectMode && (
        <button type="button" className="resv-fab" onClick={openCreateForm}>
          ＋ 예약 등록
        </button>
      )}
    </>
  );
}
