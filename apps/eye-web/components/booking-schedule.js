"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AppointmentDialog } from "./appointment-dialog";
import { BookingCalendar } from "./booking-calendar";
import { useEyeApi } from "./eye-api";
import { Modal } from "./modal";
import { ToastSlot, useToast } from "./reception-toast";
import { doctorName, useDoctors } from "./use-doctors";
import { APPOINTMENT_STATUS_LABELS, todayIso } from "../lib/format";
import { pastDayLabel, rememberedWorkDate, rememberWorkDate, savedMessage, shortDayLabel } from "../lib/reception-flow";

// 予約状況の画面（受付の［予約状況］とヘッダーのアイコンから開く。どちらも受付で見ている日付で開く）。
// 空いている枠を押すと、その日時を入れた予約登録を開く。予約のある枠を押すと、その枠の一覧を開く（名前は枠に出さない）。
export function BookingSchedule() {
  const api = useEyeApi();
  const router = useRouter();
  const doctors = useDoctors();
  const [date, setDate] = useState("");
  const [context, setContext] = useState(null);
  const [booking, setBooking] = useState(null);
  const [slotList, setSlotList] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toast, setNotice] = useToast();

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("date");
    setDate(requested && /^\d{4}-\d{2}-\d{2}$/u.test(requested) ? requested : rememberedWorkDate() || todayIso());
    api("/v1/eye/context").then((payload) => setContext(payload.context)).catch(() => setContext(null));
  }, [api]);

  function pickDay(day) {
    setDate(day);
    rememberWorkDate(day);
  }

  const canReceive = Boolean(context?.canReceive);
  const today = todayIso();
  return (
    <main className="eye-page rc-page bk-page">
      <div className="rc-toolbar">
        <h1 className="rc-title">予約状況</h1>
        <Link className="btn btn-ghost btn-sm" href={`/reception${date ? `?date=${date}` : ""}`}>受付一覧へ</Link>
        <span className="muted small">{canReceive ? "空いている枠を押すと、その日時で予約を登録します。予約のある枠を押すと、その枠の予約が出ます。" : "予約の登録は受付の担当者が行います。"}</span>
      </div>
      <ToastSlot onClose={() => setNotice("")} toast={toast} />
      {date ? (
        <BookingCalendar
          date={date}
          hoursHint
          onOpenDay={(day) => router.push(`/reception?date=${day}`)}
          onOpenSlot={(day, time, appointments) => setSlotList({ date: day, time, appointments })}
          onPickDay={pickDay}
          onPickSlot={(day, time) => { if (canReceive) setBooking({ date: day, time }); }}
          refreshKey={refreshKey}
        />
      ) : null}
      {slotList ? (
        <Modal className="dialog bk-slot-dialog" labelledBy="bk-slot-heading" onClose={() => setSlotList(null)}>
          <h2 id="bk-slot-heading">{shortDayLabel(slotList.date)} {slotList.time ? `${slotList.time.replace(/^0/u, "")} の枠` : "時刻なし"}の予約</h2>
          {slotList.appointments.length ? (
            <ul className="bk-slot-list">
              {slotList.appointments.map((item) => (
                <li key={item.appointmentId}>
                  <span className="mono">{item.time || "時刻なし"}</span>
                  <strong>{item.patientName}</strong>
                  <span className="muted small">{pastDayLabel(item, today) || APPOINTMENT_STATUS_LABELS[item.displayStatus || item.status]}{item.doctorMemberId ? ` ・ ${doctorName(doctors, item.doctorMemberId)}` : ""}</span>
                </li>
              ))}
            </ul>
          ) : <p className="muted">この枠の予約はありません。</p>}
          <div className="dialog-actions">
            <Link className="btn btn-ghost" href={`/reception?date=${slotList.date}`}>受付一覧で見る</Link>
            {canReceive ? <button className="btn btn-ghost" onClick={() => { setBooking({ date: slotList.date, time: slotList.time }); setSlotList(null); }} type="button">この枠に予約を追加</button> : null}
            <button className="btn btn-primary" onClick={() => setSlotList(null)} type="button">閉じる</button>
          </div>
        </Modal>
      ) : null}
      {booking ? (
        <AppointmentDialog
          initial={{ date: booking.date, time: booking.time, walkIn: false, purpose: "revisit" }}
          onCancel={() => setBooking(null)}
          onSaved={(appointment, { edited = false } = {}) => {
            setBooking(null);
            setRefreshKey((value) => value + 1);
            setNotice(savedMessage(appointment, { edited }));
          }}
          title="予約登録"
        />
      ) : null}
    </main>
  );
}
