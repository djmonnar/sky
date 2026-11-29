import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useStore } from "../store";
import { Card, StatusBadge, Badge, NaverBadge } from "../components/ui";
import { clock as kstClock, useNaverReservationSync } from "../components/NaverSyncStatus";
import { DOW_KO, dowIndex, fmtDate, minutes } from "../data";
import { seedFirestore, resetFirestore } from "../dev/seedFirestore";
import { isMonthlyEmployee } from "../lib/payroll";
import { latestSyncRun } from "../lib/sales";
import { isNaverReservation } from "../lib/naverReservations";
import { addDaysTo } from "../lib/loadWindow";
import { planTimesForShifts, shiftsForDay, slotSummary } from "../lib/shifts";
import type { ManagerPermissionKey, Reservation, WorkRecord } from "../data/types";

function nowHHMM(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

type AttendanceLabel = "출근전" | "근무중" | "기록필요" | "기록제출" | "퇴근완료";

function attendanceBadgeFor(workerRecords: WorkRecord[], plan: { start: string; end: string }, currentMinute: number): { label: AttendanceLabel; tone: string } {
  const activeRecords = workerRecords.filter((record) => record.status !== "미작성");
  const doneRecord = activeRecords.find((record) =>
    record.status === "승인완료" || record.status === "승인대기" || record.status === "제출"
  );
  if (doneRecord) {
    return doneRecord.actualEnd
      ? { label: "퇴근완료", tone: "green" }
      : { label: "기록제출", tone: "amber" };
  }

  const start = minutes(plan.start);
  const end = minutes(plan.end);
  if (currentMinute < start) return { label: "출근전", tone: "gray" };
  if (currentMinute <= end) return { label: "근무중", tone: "green" };
  return { label: "기록필요", tone: "amber" };
}

/** "2026-09-03" → "9/3 (수)" */
function shortDate(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7;
  return `${m}/${d} (${DOW_KO[dow]})`;
}

function won(value: number): string {
  return `${Math.round(value).toLocaleString("ko-KR")}원`;
}

function syncedAt(iso?: string): string {
  return iso ? iso.slice(5, 16).replace("T", " ") : "아직 없음";
}

function greetingFor(hour: number): string {
  if (hour < 11) return "좋은 아침이에요";
  if (hour < 17) return "좋은 오후예요";
  return "오늘도 수고 많으셨어요";
}

/** 눌러서 들어갈 수 있으면 링크, 아니면 그냥 타일 */
function KpiTile({ to, tone, icon, label, value, unit, sub }: {
  to?: string; tone?: string; icon: string; label: string; value: ReactNode; unit?: string; sub: string;
}) {
  const body = (
    <>
      <span className="dash-kpi-label"><span className="dash-kpi-ic" aria-hidden="true">{icon}</span>{label}</span>
      <strong>{value}{unit && <em>{unit}</em>}</strong>
      <small>{sub}</small>
    </>
  );
  const className = `dash-kpi ${tone ?? ""}`;
  return to ? <Link to={to} className={className}>{body}</Link> : <div className={className}>{body}</div>;
}

/** 이 시각 전은 점심, 이후는 저녁으로 나눠 보여 준다 (브레이크 15:00) */
const DINNER_FROM = "15:00";
/** 예약 시각에서 이만큼 지나면 「지난 예약」으로 접는다 (분) */
const PAST_AFTER_MIN = 60;

const ATTENDANCE_TONE: Record<AttendanceLabel, string> = {
  기록필요: "amber", 근무중: "green", 출근전: "gray", 기록제출: "amber", 퇴근완료: "gray",
};

function sumPeople(list: Reservation[]): number {
  return list.reduce((sum, r) => sum + (Number(r.people) || 0), 0);
}

/** "N분 후" / "1시간 20분 후" */
function untilText(diffMin: number): string {
  if (diffMin <= 0) return "지금";
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (!h) return `${m}분 후`;
  return m ? `${h}시간 ${m}분 후` : `${h}시간 후`;
}

/** "2026-11-29" → { label: "11월 29일 (일)", rel: "오늘" | "내일" | "어제" | "" } */
function dayLabel(key: string, todayKey: string): { label: string; rel: string } {
  const [y, m, d] = key.split("-").map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7;
  const rel = key === todayKey ? "오늘"
    : key === addDaysTo(todayKey, 1) ? "내일"
      : key === addDaysTo(todayKey, -1) ? "어제"
        : key === addDaysTo(todayKey, 2) ? "모레" : "";
  return { label: `${m}월 ${d}일 (${DOW_KO[dow]})`, rel };
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** 대시보드 예약 한 줄 — 시간 | 이름·네이버 / 인원·좌석·요청 | 상태 */
function ResvRow({ r, to, next }: { r: Reservation; to?: string; next?: boolean }) {
  const naver = isNaverReservation(r);
  const body = (
    <>
      <span className="dash-resv-time">{r.time}</span>
      <div className="dash-resv-body">
        <div className="dash-resv-name">
          <span className="dash-ellipsis">{r.name}</span>
          {naver && <NaverBadge title={r.naver?.bookingId ? `네이버 예약번호 ${r.naver.bookingId}` : undefined} />}
        </div>
        <div className="dash-resv-meta">
          <b>{r.people}명</b>
          {r.seat && <span> · {r.seat}</span>}
          {r.request && <span className="dash-resv-req"> · {r.request}</span>}
        </div>
      </div>
      <StatusBadge status={r.status} />
    </>
  );
  const className = `dash-resv${next ? " next" : ""}${r.status === "방문완료" ? " done" : ""}`;
  return to ? <Link to={to} className={className}>{body}</Link> : <div className={className}>{body}</div>;
}

export default function AdminDashboard() {
  const {
    reservations, shifts, records, employees, salesDailySummaries, salesSyncRuns, mode, loading, showToast, role, managerPermissions, profile,
  } = useStore();
  const [seeding, setSeeding] = useState(false);
  const [showPast, setShowPast] = useState(false);
  /** 예약 카드가 보는 날. null 이면 「오늘」을 따라간다(자정이 지나면 저절로 다음 날). */
  const [pickedDate, setPickedDate] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const naverSync = useNaverReservationSync();
  const isAdmin = role === "admin";
  const canAccess = (key: ManagerPermissionKey) => isAdmin || (role === "manager" && managerPermissions[key]);
  const todayStr = useMemo(() => fmtDate(now), [now]);
  const todayDow = useMemo(() => dowIndex(now), [now]);
  const currentMinute = useMemo(() => minutes(nowHHMM(now)), [now]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const runSeed = async () => {
    setSeeding(true);
    try {
      showToast(await seedFirestore());
    } catch (e) {
      showToast(`seed 실패: ${(e as Error).message}`);
    } finally {
      setSeeding(false);
    }
  };

  const runReset = async () => {
    if (!window.confirm("기존 근무표·직원·예약·급여 데이터를 모두 지우고 슬롯 모델 샘플 데이터로 다시 채웁니다.\n(로그인 계정은 유지됩니다)\n계속할까요?")) return;
    setSeeding(true);
    try {
      showToast(await resetFirestore());
    } catch (e) {
      showToast(`재설정 실패: ${(e as Error).message}`);
    } finally {
      setSeeding(false);
    }
  };

  /* ---- 오늘 ---- */
  const todayReservations = reservations.filter((r) => r.date === todayStr);
  const activeResv = todayReservations
    .filter((r) => r.status !== "취소" && r.status !== "노쇼")
    .sort((a, b) => a.time.localeCompare(b.time));
  const guestCount = sumPeople(activeResv);
  const warnResv = todayReservations.filter((r) => r.status === "확인전화필요");
  const groupResv = todayReservations.filter((r) => r.status === "단체");
  const resvLink = canAccess("reservations") ? "/reservations" : undefined;
  const naverCount = activeResv.filter(isNaverReservation).length;
  // 오늘 기준 「지난 예약」: 예약 시각 + 1시간이 지났거나 방문완료
  const isPastToday = (r: Reservation) => r.status === "방문완료" || minutes(r.time) + PAST_AFTER_MIN < currentMinute;

  /* ---- 예약 카드: 화살표·달력으로 고른 날 ---- */
  const viewDate = pickedDate ?? todayStr;
  const viewingToday = viewDate === todayStr;
  const viewDay = dayLabel(viewDate, todayStr);
  const moveViewDate = (delta: number) => {
    const next = addDaysTo(viewDate, delta);
    setPickedDate(next === todayStr ? null : next);
    setShowPast(false);
  };
  const pickViewDate = (value: string) => {
    if (!DATE_KEY.test(value)) return;
    setPickedDate(value === todayStr ? null : value);
    setShowPast(false);
  };
  const viewResvLink = resvLink ? (viewingToday ? resvLink : `${resvLink}?date=${viewDate}`) : undefined;
  const dayResv = viewingToday
    ? activeResv
    : reservations
      .filter((r) => r.date === viewDate && r.status !== "취소" && r.status !== "노쇼")
      .sort((a, b) => a.time.localeCompare(b.time));
  const dayGuests = sumPeople(dayResv);
  const dayNaver = dayResv.filter(isNaverReservation).length;
  const dayGroups = dayResv.filter((r) => r.status === "단체").length;

  // 오늘을 볼 때만: 지난 예약은 접고 다가오는 예약을 먼저 (다 지났으면 접지 않고 전부)
  const pastResv = viewingToday ? dayResv.filter(isPastToday) : [];
  const upcomingResv = dayResv.filter((r) => !pastResv.includes(r));
  const foldPast = pastResv.length > 0 && upcomingResv.length > 0;
  const visibleResv = foldPast && !showPast ? upcomingResv : dayResv;
  const lunchResv = visibleResv.filter((r) => r.time < DINNER_FROM);
  const dinnerResv = visibleResv.filter((r) => r.time >= DINNER_FROM);
  const nextResv = viewingToday ? upcomingResv.find((r) => minutes(r.time) >= currentMinute) : undefined;
  const nextGroup = nextResv ? upcomingResv.filter((r) => r.time === nextResv.time) : [];

  // 미리 챙길 것: 아직 안 지난 단체 세팅 + 확인전화, 시간순
  const todoItems = [
    ...groupResv.map((r) => ({ kind: "group" as const, r })),
    ...warnResv.map((r) => ({ kind: "call" as const, r })),
  ]
    .filter(({ r }) => !isPastToday(r))
    .sort((a, b) => a.r.time.localeCompare(b.r.time));

  const todayShifts = shiftsForDay(shifts, todayStr, todayDow);
  const todayWorkers = Array.from(new Set(todayShifts.map((s) => s.employeeId)))
    .map((employeeId) => {
      const workerShifts = todayShifts.filter((s) => s.employeeId === employeeId);
      const emp = employees.find((e) => e.id === employeeId);
      const plan = planTimesForShifts(workerShifts);
      return {
        employeeId,
        name: emp?.name ?? workerShifts[0]?.employeeName ?? "직접 입력",
        meta: `${slotSummary(workerShifts)}${emp ? "" : " · 직접 입력"} · ${plan.start}–${plan.end}`,
        slot: slotSummary(workerShifts),
        hours: `${plan.start}–${plan.end}`,
        attendance: attendanceBadgeFor(
          records.filter((record) => record.empId === employeeId && record.date === todayStr),
          plan,
          currentMinute,
        ),
      };
    });
  // 손이 가야 하는 사람(기록필요)부터, 그다음 근무중 → 출근전 → 제출 → 퇴근 순
  const ATTENDANCE_ORDER: AttendanceLabel[] = ["기록필요", "근무중", "출근전", "기록제출", "퇴근완료"];
  todayWorkers.sort((a, b) => ATTENDANCE_ORDER.indexOf(a.attendance.label) - ATTENDANCE_ORDER.indexOf(b.attendance.label));
  const attendanceCounts = todayWorkers.reduce<Record<AttendanceLabel, number>>((acc, worker) => {
    acc[worker.attendance.label] += 1;
    return acc;
  }, { 출근전: 0, 근무중: 0, 기록필요: 0, 기록제출: 0, 퇴근완료: 0 });

  const pendingRecords = records.filter((r) => {
    if (!(r.status === "승인대기" || r.status === "제출")) return false;
    const emp = employees.find((e) => e.id === r.empId);
    return !emp || !isMonthlyEmployee(emp);
  });

  /* ---- POS 매출: 일 합계(OK포스 엑셀을 올린 날은 OK포스, 아니면 네이버 플레이스플러스).
     네이버 것은 내일 새벽에 오므로 "가장 최근 날"을 보여준다 ---- */
  const posLatest = useMemo(
    () => [...salesDailySummaries]
      .filter((row) => row.businessDate <= todayStr)
      .sort((a, b) => b.businessDate.localeCompare(a.businessDate))[0] ?? null,
    [salesDailySummaries, todayStr],
  );
  const monthKey = todayStr.slice(0, 7);
  const posMonthRows = salesDailySummaries.filter((row) => row.businessDate.startsWith(monthKey));
  const posMonthTotal = posMonthRows.reduce((sum, row) => sum + row.netAmount, 0);
  const latestSalesSync = latestSyncRun(salesSyncRuns);

  const userName = mode === "live"
    ? (profile?.name ?? "관리자")
    : (role === "admin" ? "김지현" : "매니저");
  const todoCount = pendingRecords.length + warnResv.length;

  return (
    <>
      {/* ── 오늘 ── */}
      <div className="dash-head">
        <div>
          <div className="dash-date">{now.getMonth() + 1}월 {now.getDate()}일 {DOW_KO[todayDow]}요일</div>
          <div className="dash-greet">{greetingFor(now.getHours())}, {userName}님</div>
        </div>
      </div>

      {/* 라이브 모드 + 빈 DB: 초기 seed 안내 */}
      {isAdmin && mode === "live" && !loading && employees.length === 0 && (
        <Card title="초기 데이터 설정" icon="🌱">
          <p className="muted small" style={{ margin: "0 0 12px" }}>
            Firestore에 아직 매장 데이터가 없습니다. 데모 데이터를 넣어 시작하거나,
            Firebase 콘솔에서 직접 직원/근무표를 등록할 수 있습니다.
          </p>
          <button className="btn btn-primary" disabled={seeding} onClick={runSeed}>
            {seeding ? "넣는 중..." : "🌱 데모 데이터로 시작하기"}
          </button>
        </Card>
      )}

      {/* ── 핵심 숫자 ── */}
      <div className="dash-kpis">
        <KpiTile
          to={resvLink}
          icon="📋"
          label="오늘 예약"
          value={activeResv.length}
          unit="건"
          sub={activeResv.length
            ? [`${guestCount}명`, naverCount ? `네이버 ${naverCount}` : "", groupResv.length ? `단체 ${groupResv.length}` : ""].filter(Boolean).join(" · ")
            : "예약 없음"}
        />
        <KpiTile
          to={canAccess("scheduleManage") ? "/schedule-manage" : undefined}
          icon="👥"
          label="오늘 근무"
          value={todayWorkers.length}
          unit="명"
          sub={todayWorkers.length
            ? `근무중 ${attendanceCounts.근무중} · 출근전 ${attendanceCounts.출근전}`
            : "배치 없음"}
        />
        {canAccess("sales") && (
          <KpiTile
            to="/finance"
            icon="💰"
            label={posLatest ? `POS 매출 · ${shortDate(posLatest.businessDate)}${posLatest.okpos ? " · OK포스" : ""}` : "POS 매출"}
            value={posLatest ? Math.round(posLatest.netAmount).toLocaleString("ko-KR") : "—"}
            unit={posLatest ? "원" : undefined}
            sub={!posLatest
              ? "아직 받은 매출 없음"
              : posMonthRows.length
                ? `이번 달 ${won(posMonthTotal)} · ${posMonthRows.length}일치`
                : "이번 달 아직 없음"}
          />
        )}
        <KpiTile
          to={isAdmin ? "/payroll" : undefined}
          tone={todoCount > 0 ? "warn" : ""}
          icon="✅"
          label="확인할 일"
          value={todoCount}
          unit="건"
          sub={todoCount
            ? [pendingRecords.length ? `근무기록 ${pendingRecords.length}` : "", warnResv.length ? `확인전화 ${warnResv.length}` : ""].filter(Boolean).join(" · ")
            : "밀린 일 없음"}
        />
      </div>

      <div className="grid grid-main-side">
        <div className="stack">
          {/* 미리 챙길 것: 단체 세팅·확인전화가 있을 때만, 한 카드에 시간순 */}
          {todoItems.length > 0 && (
            <Card title={<>미리 챙길 것 <span className="dash-count">{todoItems.length}</span></>} icon="📌" className="dash-todo-card">
              <div className="dash-todo">
                {todoItems.map(({ kind, r }) => {
                  const body = (
                    <>
                      <span className="dash-todo-ic" aria-hidden="true">{kind === "group" ? "👥" : "📞"}</span>
                      <span className="dash-todo-time">{r.time}</span>
                      <span className="dash-todo-body">
                        <span className="dash-todo-main">
                          <span className="dash-ellipsis">
                            {kind === "group" ? `단체 ${r.people}명 · ${r.name}` : `${r.name} 확인전화`}
                          </span>
                          {isNaverReservation(r) && <NaverBadge />}
                        </span>
                        <span className="dash-todo-sub">
                          {kind === "group"
                            ? `${r.seat || "좌석 미정"} · 사전 세팅${r.request ? ` · ${r.request}` : ""}`
                            : `${r.people}명 · ${r.phone || "연락처 없음"}`}
                        </span>
                      </span>
                      {resvLink && <span className="dash-chev" aria-hidden="true">›</span>}
                    </>
                  );
                  const className = `dash-todo-row ${kind === "group" ? "warn" : "danger"}`;
                  return resvLink
                    ? <Link to={resvLink} className={className} key={`${kind}-${r.id}`}>{body}</Link>
                    : <div className={className} key={`${kind}-${r.id}`}>{body}</div>;
                })}
              </div>
            </Card>
          )}

          {/* 예약: ‹ › 로 하루씩, 가운데 날짜를 누르면 달력. 점심/저녁으로 나누고 오늘은 지난 예약을 접는다 */}
          <Card
            title={<>{viewDay.rel ? `${viewDay.rel} 예약` : "예약"} {dayResv.length > 0 && <span className="dash-count">{dayResv.length}</span>}</>}
            icon="📋"
            action={viewResvLink ? <Link to={viewResvLink} className="card-link">전체 보기 ›</Link> : undefined}
          >
            <div className="dash-datebar">
              <button type="button" className="dash-date-step" aria-label="전날 예약 보기" onClick={() => moveViewDate(-1)}>‹</button>
              <label className="dash-date-pick">
                <span className="dash-date-cal" aria-hidden="true">📅</span>
                <span className="dash-date-text">{viewDay.label}</span>
                {viewDay.rel && <span className={`dash-date-rel ${viewingToday ? "today" : ""}`}>{viewDay.rel}</span>}
                <input
                  type="date"
                  aria-label="날짜 골라 예약 보기"
                  value={viewDate}
                  onChange={(e) => pickViewDate(e.target.value)}
                  onClick={(e) => {
                    try { e.currentTarget.showPicker?.(); } catch { /* 지원 안 하면 기본 동작 */ }
                  }}
                />
              </label>
              <button type="button" className="dash-date-step" aria-label="다음날 예약 보기" onClick={() => moveViewDate(1)}>›</button>
              {!viewingToday && (
                <button type="button" className="dash-date-today" onClick={() => pickViewDate(todayStr)}>오늘</button>
              )}
            </div>

            {dayResv.length > 0 ? (
              <>
                <div className="dash-resv-summary">
                  <span className="dash-pill"><b>{dayResv.length}</b>팀 · <b>{dayGuests}</b>명</span>
                  {dayNaver > 0 && (
                    <span className="dash-pill naver"><span className="naver-n" aria-hidden="true">N</span>네이버 <b>{dayNaver}</b></span>
                  )}
                  {dayResv.length - dayNaver > 0 && (
                    <span className="dash-pill">직접 <b>{dayResv.length - dayNaver}</b></span>
                  )}
                  {dayGroups > 0 && <span className="dash-pill warn">단체 <b>{dayGroups}</b></span>}
                </div>

                {nextResv && (
                  <div className="dash-next">
                    <span className="dash-next-label">다음 예약</span>
                    <span className="dash-next-main">
                      <b>{nextResv.time}</b> · {nextGroup.length > 1 ? `${nextGroup.length}팀 ${sumPeople(nextGroup)}명` : `${nextResv.name} ${nextResv.people}명`}
                    </span>
                    <span className="dash-next-when">{untilText(minutes(nextResv.time) - currentMinute)}</span>
                  </div>
                )}

                {foldPast && (
                  <button type="button" className="dash-past-toggle" onClick={() => setShowPast((v) => !v)} aria-expanded={showPast}>
                    {showPast ? "지난 예약 접기" : `지난 예약 ${pastResv.length}건 보기`}
                    <span className={`dash-past-chev ${showPast ? "open" : ""}`} aria-hidden="true">›</span>
                  </button>
                )}

                {([["점심", lunchResv], ["저녁", dinnerResv]] as const).map(([label, list]) => list.length > 0 && (
                  <div className="dash-meal" key={label}>
                    <div className="dash-meal-head">
                      <span>{label === "점심" ? "☀️" : "🌙"} {label}</span>
                      <em>{list.length}팀 · {sumPeople(list)}명</em>
                    </div>
                    <div className="dash-resv-list">
                      {list.map((r) => (
                        <ResvRow key={r.id} r={r} to={viewResvLink} next={nextResv?.time === r.time && !pastResv.includes(r)} />
                      ))}
                    </div>
                  </div>
                ))}
              </>
            ) : (
              <div className="empty-state">{viewingToday ? "오늘" : viewDay.label} 예약이 없습니다.</div>
            )}
          </Card>

          {/* 직원 출근 현황: 상태별로 묶고 이름은 촘촘하게 */}
          <Card
            title={<>직원 출근 현황 {todayWorkers.length > 0 && <span className="dash-count">{todayWorkers.length}</span>}</>}
            icon="👥"
            action={canAccess("scheduleManage") ? <Link to="/schedule-manage" className="card-link">근무표 ›</Link> : undefined}
          >
            {todayWorkers.length > 0 ? (
              <div className="attend-groups">
                {ATTENDANCE_ORDER.map((label) => {
                  const group = todayWorkers.filter((worker) => worker.attendance.label === label);
                  if (group.length === 0) return null;
                  return (
                    <div className={`attend-group tone-${ATTENDANCE_TONE[label]}`} key={label}>
                      <div className="attend-group-head">
                        <span className="attend-dot" aria-hidden="true" />
                        {label}
                        <b>{group.length}</b>
                      </div>
                      <div className="attend-grid">
                        {group.map((worker) => (
                          <div key={worker.employeeId} className="attend-cell" title={worker.meta}>
                            <span className="avatar">{worker.name[0]}</span>
                            <div className="attend-body">
                              <div className="attend-name">{worker.name}</div>
                              <div className="attend-meta">{worker.slot}</div>
                              <div className="attend-meta num">{worker.hours}</div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="empty-state">오늘 배치된 근무가 없습니다.</div>
            )}
          </Card>
        </div>

        <div className="stack side-panel">
          {/* 근무기록 승인 대기: 있을 때만 */}
          {pendingRecords.length > 0 && (
            <Card title="근무기록 승인 대기" icon="🗂️" action={isAdmin ? <Link to="/payroll" className="card-link">승인하러 가기 ›</Link> : undefined}>
              {pendingRecords.slice(0, 4).map((r) => {
                const emp = employees.find((e) => e.id === r.empId);
                if (!emp) return null;
                return (
                  <div className="list-row" key={r.id}>
                    <span className="avatar">{emp.name[0]}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="bold small">{emp.name} <span className="muted">· {r.date.slice(5).replace("-", "/")}</span></div>
                      <div className="muted small num dash-ellipsis">{r.actualStart}–{r.actualEnd}{r.note ? ` · ${r.note}` : ""}</div>
                    </div>
                    <Badge tone="amber">대기</Badge>
                  </div>
                );
              })}
              {pendingRecords.length > 4 && <div className="muted small" style={{ marginTop: 8 }}>외 {pendingRecords.length - 4}건</div>}
            </Card>
          )}

          {/* 데이터 연결 상태: 작게 */}
          {(canAccess("sales") || naverSync) && (
            <Card title="데이터 연결" icon="🔄" action={canAccess("sales") ? <Link to="/finance" className="card-link">매출·매입 ›</Link> : undefined}>
              <div className="dash-sync">
                {naverSync && (
                  <span>
                    <NaverBadge title="네이버 예약 동기화" />
                    예약 <b>{kstClock(naverSync.lastRunAt) ?? "아직 없음"}</b>
                    {!(naverSync.status === "success" || naverSync.status === "partial") && <Badge tone="amber">못 받음</Badge>}
                  </span>
                )}
                {canAccess("sales") && (
                  <span>POS 매출 <b>{syncedAt(latestSalesSync?.finishedAt || latestSalesSync?.startedAt)}</b>{latestSalesSync?.status && latestSalesSync.status !== "success" ? <Badge tone="amber">{latestSalesSync.status}</Badge> : null}</span>
                )}
              </div>
            </Card>
          )}

          {/* 관리자 데이터 도구 (라이브) */}
          {isAdmin && mode === "live" && !loading && employees.length > 0 && (
            <details className="reset-tool">
              <summary>🛠️ 관리자 데이터 도구</summary>
              <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
                <button className="btn btn-outline btn-sm" disabled={seeding} onClick={runReset}>
                  {seeding ? "처리 중..." : "♻️ 슬롯 모델 샘플로 재설정"}
                </button>
                <span className="muted small">기존 근무표가 옛 형식이거나 비어 있을 때 사용</span>
              </div>
            </details>
          )}
        </div>
      </div>
    </>
  );
}
