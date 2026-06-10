import { useEffect, useState, useRef } from "react"
import { useNavigate } from "react-router-dom"
import mqtt from "mqtt"
import { auth, db } from "../firebase"
import { signOut, onAuthStateChanged } from "firebase/auth"
import { doc, getDoc, collection, query, orderBy, limit, getDocs, where, Timestamp, addDoc, serverTimestamp } from "firebase/firestore"
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from "recharts"

// ── Responsive hook ───────────────────────────────────────────
function useIsMobile() {
  const [w, setW] = useState(typeof window !== "undefined" ? window.innerWidth : 1200)
  useEffect(() => {
    const h = () => setW(window.innerWidth)
    window.addEventListener("resize", h)
    return () => window.removeEventListener("resize", h)
  }, [])
  return w < 768
}

// ── Constants ─────────────────────────────────────────────────
const VALVES = [
  { id: 1, key: "vanNuoc",   label: "Van nước",    icon: "🚰", color: "#0ea5e9", desc: "Cấp nước vào bồn trộn" },
  { id: 2, key: "vanPhan",   label: "Van phân",    icon: "🌿", color: "#10b981", desc: "Cấp phân vào bồn trộn" },
  { id: 3, key: "vanLuong2", label: "Van lượng 2", icon: "⚙",  color: "#8b5cf6", desc: "Van điều tiết lưu lượng" },
]

const SCHEDULE_ITEMS = [
  { label:"Bơm nước tưới",    icon:"💧", color:"#0ea5e9", bg:"#eff6ff", bd:"#bfdbfe",
    hKey:"irrigHour", mKey:"irrigMin", dKey:"irrigDur", desc:"Bơm nước vào hệ thống tưới" },
  { label:"Bơm phân tưới", icon:"🌿", color:"#10b981", bg:"#f0fdf4", bd:"#a7f3d0",
    hKey:"phanHour",  mKey:"phanMin",  dKey:"phanDur",  desc:"Bơm phân tưới cây" },
  { label:"Động cơ trộn phân",icon:"⚙",  color:"#f59e0b", bg:"#fffbeb", bd:"#fde68a",
    hKey:"tronHour",  mKey:"tronMin",  dKey:"tronDur",  desc:"Khuấy trộn dung dịch phân" },
]

const EMPTY_SENSORS = {
  humidity: null, temperature: null, conductivity: null, ph: null,
  nitrogen: null, phosphorus: null,  potassium: null,
  salinity: null, tds_soil: null,    tds_water: null,
  pressure: null, float_switch: false, timestamp: null,
}

const TABS = [
  { id:"overview", label:"Tổng quan",  icon:"📊" },
  { id:"control",  label:"Điều khiển", icon:"🎛"  },
  { id:"sensors",  label:"Cảm biến",   icon:"📡" },
  { id:"history",  label:"Lịch sử",    icon:"📋" },
]

const moistureColor = v =>
  v === null ? "#94a3b8" : v < 40 ? "#ef4444" : v < 65 ? "#f59e0b" : "#10b981"
const phColor = v =>
  v === null ? "#94a3b8" : v < 5.5 ? "#f59e0b" : v > 7.5 ? "#8b5cf6" : "#10b981"

const card = {
  background: "#fff", borderRadius: 16,
  boxShadow: "0 1px 4px rgba(0,0,0,.07)", border: "1px solid #f1f5f9",
}
const primaryBtn = {
  width:"100%", padding:"13px 0", borderRadius:12, border:"none",
  background:"linear-gradient(135deg,#10b981,#059669)",
  color:"#fff", fontWeight:700, fontSize:14, cursor:"pointer",
  boxShadow:"0 2px 8px rgba(16,185,129,.3)",
}
const secondaryBtn = {
  padding:"8px 16px", borderRadius:10, border:"1px solid #e2e8f0",
  background:"#f8fafc", color:"#475569", fontWeight:600, fontSize:13, cursor:"pointer",
}

// ── Main component ────────────────────────────────────────────
export default function Dashboard() {
  const isMobile = useIsMobile()
  const [tab,          setTab]          = useState("overview")
  const [connected,    setConnected]    = useState(false)
  const [selectedMode, setSelectedMode] = useState("AUTO")
  const [activeMode,   setActiveMode]   = useState("MANUAL")
  const [autoRun,      setAutoRun]      = useState(false)
  const [autoWarning,  setAutoWarning]  = useState([])   // danh sách điều kiện còn thiếu

  // ── Trạng thái chế độ thủ công ─────────────────────────────
  const [irrigOn,        setIrrigOn]        = useState(false)   // Bơm tưới ON/OFF
  const [irrigMode,      setIrrigModeState] = useState("nuoc")  // "nuoc" | "phan"
  const [khuayOn,        setKhuayOn]        = useState(false)   // Động cơ khuấy ON/OFF
  const [pumpIrrigSpeed, setPumpIrrigSpeed] = useState(0)       // Tốc độ bơm tưới 0-100%
  const [pumpFillSpeed,  setPumpFillSpeed]  = useState(0)       // Tốc độ bơm vào bồn 0-100%
  const [fillVolume,     setFillVolume]     = useState("")      // mL cần bơm vào bồn
  const [fillActive,     setFillActive]     = useState(false)   // Đang bơm vào bồn

  const [schedule, setSchedule] = useState({
    irrigHour:"6",  irrigMin:"00", irrigDur:"30",
    phanHour:"7",   phanMin:"00",  phanDur:"15",
    tronHour:"7",   tronMin:"20",  tronDur:"10",
  })
  const sch    = (key) => schedule[key]
  const setSch = (key, val) => setSchedule(p => ({ ...p, [key]: val }))
  const setSchClamped = (key, val, min, max) => {
    const s = String(val).replace(/[^0-9]/g, "")   // chỉ cho phép số
    if (s === "") { setSch(key, ""); return }
    const n = Math.min(max, Math.max(min, parseInt(s, 10)))
    setSch(key, String(n))
  }

  const [setpoints, setSetpoints] = useState({ humidity:"0", ph:"0", tds:"0", pressure:"0", n:"0", p:"0", k:"0" })

  // ── Trạng thái van điện từ (phản hồi từ PLC qua MQTT) ──────
  const [vanNuoc,   setVanNuoc]   = useState(false)  // Q0.2 Van nước
  const [vanPhan,   setVanPhan]   = useState(false)  // Q0.3 Van phân
  const [vanLuong2, setVanLuong2] = useState(false)  // Q0.4 Van lượng 2

  const [sensors,      setSensors]      = useState(EMPTY_SENSORS)
  const [chartData,    setChartData]    = useState([])   // live MQTT — tích lũy real-time
  const [historyData,  setHistoryData]  = useState([])   // Firebase — tab lịch sử
  const [valveHistory, setValveHistory] = useState([])
  const [loadingChart, setLoadingChart] = useState(false)

  const [userRole,      setUserRole]      = useState(null)
  const [userEmail,     setUserEmail]     = useState("")
  const [fbStatus,      setFbStatus]      = useState(null)   // null | "ok" | "error"
  const [fbLastTs,      setFbLastTs]      = useState(null)   // thời điểm lưu Firebase thành công gần nhất
  const [historyHours,  setHistoryHours]  = useState(2)      // khoảng thời gian hiện: 1 / 2 / 6 / 24h
  const clientRef          = useRef(null)
  const speedTimer1        = useRef(null)
  const speedTimer2        = useRef(null)
  const lastFirebaseSave   = useRef(0)      // timestamp ms — lưu Firebase mỗi 60s
  const navigate           = useNavigate()

  const ctrl = useRef({
    irrigOn: false, irrigMode: "nuoc", khuayOn: false,
    fillTank: false, fillStart: false, fillVolume: 0,
    pumpIrrigSpeed: 0, pumpFillSpeed: 0,
    activeMode: "MANUAL", autoRun: false,
  })

  // ── PLC status (từ DB9 qua MQTT irrigation/status) ───────────
  const [plcStatus, setPlcStatus] = useState({
    physManual: false, pipeBurst: false, webEnabled: true,
    irrigRunning: false, phanRunning: false, tronRunning: false, autoRunning: false,
    fillRunning: false,
  })
  const plcStatusRef = useRef({ physManual: false, fillRunning: false })

  // ── Auth ─────────────────────────────────────────────────────
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async user => {
      if (!user) { navigate("/login"); return }
      setUserEmail(user.email)
      try {
        const snap = await getDoc(doc(db, "users", user.uid))
        if (snap.exists()) setUserRole(snap.data().role)
      } catch {}
    })
    return () => unsub()
  }, [])

  // ── MQTT ─────────────────────────────────────────────────────
  useEffect(() => {
    const client = mqtt.connect(
      `wss://${import.meta.env.VITE_HIVEMQ_HOST}:8884/mqtt`,
      {
        username:        import.meta.env.VITE_HIVEMQ_USER,
        password:        import.meta.env.VITE_HIVEMQ_PASS,
        clientId:        `web-${Math.random().toString(16).slice(2)}`,
        keepalive:       60,
        reconnectPeriod: 5000,
        connectTimeout:  30_000,
        clean:           true,
      }
    )
    client.on("connect", () => {
      setConnected(true)
      client.subscribe("irrigation/sensors")
      client.subscribe("irrigation/sensor/data")
      client.subscribe("irrigation/control/status")
      client.subscribe("irrigation/status")
      client.subscribe("irrigation/settings/thresholds")  // ← đồng bộ ngưỡng từ PLC
      client.subscribe("irrigation/settings/schedule")    // ← đồng bộ lịch trình từ PLC
      ;[1, 2, 3].forEach(v => client.subscribe(`irrigation/zone${v}/valve/status`))
    })
    client.on("message", (topic, msg) => {
      try {
        const d = JSON.parse(msg.toString())

        // ── Cảm biến ──
        if (topic === "irrigation/sensors" || topic === "irrigation/sensor/data") {
          const sensorData = {
            humidity:     d.humidity     ?? null,
            temperature:  d.temperature  ?? null,
            conductivity: d.conductivity ?? null,
            ph:           d.ph           ?? null,
            nitrogen:     d.nitrogen     ?? null,
            phosphorus:   d.phosphorus   ?? null,
            potassium:    d.potassium    ?? null,
            salinity:     d.salinity     ?? null,
            tds_soil:     d.tds_soil     ?? null,
            tds_water:    d.tds_water    ?? null,
            pressure:     d.pressure     ?? null,
            float_switch: d.float_switch ?? false,
            timestamp:    d.timestamp    ?? null,
          }
          setSensors(sensorData)

          // ── Lưu Firebase mỗi 60 giây ──
          const now = Date.now()
          if (now - lastFirebaseSave.current >= 60_000) {
            lastFirebaseSave.current = now
            addDoc(collection(db, "sensor_history"), {
              humidity:     sensorData.humidity,
              temperature:  sensorData.temperature,
              conductivity: sensorData.conductivity,
              ph:           sensorData.ph,
              nitrogen:     sensorData.nitrogen,
              phosphorus:   sensorData.phosphorus,
              potassium:    sensorData.potassium,
              salinity:     sensorData.salinity,
              tds_soil:     sensorData.tds_soil,
              tds_water:    sensorData.tds_water,
              pressure:     sensorData.pressure,
              float_switch: sensorData.float_switch,
              timestamp:    serverTimestamp(),
            }).then(() => {
              setFbStatus("ok")
              setFbLastTs(new Date().toLocaleTimeString("vi-VN"))
            }).catch(e => {
              console.error("❌ Firebase sensor save:", e)
              setFbStatus("error")
              alert(`❌ Không thể lưu Firebase:\n${e.message}\n\nKiểm tra Firestore Security Rules tại Firebase Console.`)
            })
          }
        }

        // ── Trạng thái PLC (DB9) ──
        if (topic === "irrigation/status") {
          const prev = plcStatusRef.current
          const next = {
            physManual:   d.physManual   ?? false,
            pipeBurst:    d.pipeBurst    ?? false,
            webEnabled:   d.webEnabled   ?? true,
            irrigRunning: d.irrigRunning ?? false,
            phanRunning:  d.phanRunning  ?? false,
            tronRunning:  d.tronRunning  ?? false,
            autoRunning:  d.autoRunning  ?? false,
            fillRunning:  d.fillRunning  ?? false,
          }
          setPlcStatus(next)
          plcStatusRef.current = next
          // Khi PLC tự dừng bơm nước vào bồn (HSC đếm đủ ml) → reset UI
          if (prev.fillRunning && !next.fillRunning) {
            ctrl.current.fillStart  = false
            ctrl.current.fillVolume = 0
            setFillActive(false)
          }
          // Khi nhả nút manual vật lý → tự đồng bộ lại trạng thái web → PLC
          if (prev.physManual && !next.physManual) {
            setTimeout(() => {
              const c = ctrl.current
              pub("irrigation/control/set", JSON.stringify({
                pumpForwardNuoc: c.irrigOn && c.irrigMode === "nuoc",
                pumpForwardPhan: c.irrigOn && c.irrigMode === "phan",
                pumpReverse:     c.fillTank,
                fillStart:       c.fillStart,
                mixer:           c.khuayOn,
                pumpIrrigSpeed:  c.pumpIrrigSpeed,
                pumpFillSpeed:   c.pumpFillSpeed,
                fillVolume:      c.fillVolume,
                mode:            c.activeMode,
                autoRun:         c.autoRun,
              }))
            }, 500)
          }
        }

        // ── Đồng bộ ngưỡng từ PLC sau khi restart ──
        if (topic === "irrigation/settings/thresholds") {
          setSetpoints(p => ({
            ...p,
            humidity: d.setHumidity != null ? String(d.setHumidity) : p.humidity,
            ph:       d.setPH       != null ? String(d.setPH)       : p.ph,
            tds:      d.setTDS      != null ? String(d.setTDS)      : p.tds,
            pressure: d.setPressure != null ? String(d.setPressure) : p.pressure,
            n:        d.setN        != null ? String(d.setN)        : p.n,
            p:        d.setP        != null ? String(d.setP)        : p.p,
            k:        d.setK        != null ? String(d.setK)        : p.k,
          }))
          log.info?.("📥 Sync ngưỡng từ PLC:", d)
        }

        // ── Đồng bộ lịch trình từ PLC sau khi restart ──
        if (topic === "irrigation/settings/schedule") {
          setSchedule(p => ({
            ...p,
            irrigHour: d.irrigHour != null ? String(d.irrigHour) : p.irrigHour,
            irrigMin:  d.irrigMin  != null ? String(d.irrigMin)  : p.irrigMin,
            irrigDur:  d.irrigDur  != null ? String(d.irrigDur)  : p.irrigDur,
            phanHour:  d.phanHour  != null ? String(d.phanHour)  : p.phanHour,
            phanMin:   d.phanMin   != null ? String(d.phanMin)   : p.phanMin,
            phanDur:   d.phanDur   != null ? String(d.phanDur)   : p.phanDur,
            tronHour:  d.tronHour  != null ? String(d.tronHour)  : p.tronHour,
            tronMin:   d.tronMin   != null ? String(d.tronMin)   : p.tronMin,
            tronDur:   d.tronDur   != null ? String(d.tronDur)   : p.tronDur,
          }))
        }

        // ── Trạng thái van (phản hồi từ simulator) ──
        const m = topic.match(/zone(\d+)\/valve\/status/)
        if (m) {
          const id = +m[1]
          if (id === 1) setVanNuoc(!!d.valve)
          if (id === 2) setVanPhan(!!d.valve)
          if (id === 3) setVanLuong2(!!d.valve)
        }
      } catch {}
    })
    client.on("disconnect", () => setConnected(false))
    client.on("offline",    () => setConnected(false))
    client.on("error", (err) => { console.error("MQTT error:", err.message); setConnected(false) })
    clientRef.current = client
    return () => client.end()
  }, [])

  // ── Append vào chart live mỗi khi sensors thay đổi ──────────
  useEffect(() => {
    if (sensors.humidity === null && sensors.temperature === null) return  // bỏ qua state khởi tạo rỗng
    setChartData(prev => {
      const point = {
        time:         new Date().toLocaleTimeString("vi-VN", { hour:"2-digit", minute:"2-digit", second:"2-digit" }),
        humidity:     sensors.humidity,
        ph:           sensors.ph,
        temperature:  sensors.temperature,
        pressure:     sensors.pressure,
        conductivity: sensors.conductivity,
        salinity:     sensors.salinity,
        nitrogen:     sensors.nitrogen,
        phosphorus:   sensors.phosphorus,
        potassium:    sensors.potassium,
        tds_soil:     sensors.tds_soil,
        tds_water:    sensors.tds_water,
      }
      const next = [...prev, point]
      return next.length > 300 ? next.slice(-300) : next
    })
  }, [sensors])

  // ── Firebase history — getDocs + auto-refresh 2 phút ────────
  const loadHistory = async () => {
    setLoadingChart(true)
    try {
      const since = Timestamp.fromDate(new Date(Date.now() - historyHours * 60 * 60 * 1000))
      const sq = query(
        collection(db, "sensor_history"),
        where("timestamp", ">=", since),
        orderBy("timestamp", "asc"),
        limit(200)
      )
      const snaps = await getDocs(sq)
      setHistoryData(snaps.docs.map(d => ({
        time:         d.data().timestamp?.toDate().toLocaleTimeString("vi-VN", { hour:"2-digit", minute:"2-digit" }),
        humidity:     d.data().humidity,
        ph:           d.data().ph,
        temperature:  d.data().temperature,
        pressure:     d.data().pressure,
        conductivity: d.data().conductivity,
        salinity:     d.data().salinity,
        nitrogen:     d.data().nitrogen,
        phosphorus:   d.data().phosphorus,
        potassium:    d.data().potassium,
        tds_soil:     d.data().tds_soil,
        tds_water:    d.data().tds_water,
      })))
      const vq = query(collection(db, "valve_history"), orderBy("timestamp", "desc"), limit(60))
      const vs  = await getDocs(vq)
      setValveHistory(vs.docs.map(d => ({
        time:  d.data().timestamp?.toDate().toLocaleString("vi-VN"),
        zone:  d.data().zone,
        state: d.data().state,
      })))
    } catch (e) { console.error("❌ Firebase history:", e) }
    setLoadingChart(false)
  }

  // Xóa cảnh báo AUTO khi người dùng cập nhật ngưỡng hoặc lịch trình
  useEffect(() => {
    if (autoWarning.length > 0) setAutoWarning([])
  }, [setpoints, schedule])

  // Load khi vào tab history hoặc đổi khoảng thời gian
  useEffect(() => {
    if (tab !== "history") return
    loadHistory()
    const timer = setInterval(loadHistory, 2 * 60 * 1000)  // auto-refresh mỗi 2 phút
    return () => clearInterval(timer)
  }, [tab, historyHours])

  // ── MQTT publish ─────────────────────────────────────────────
  const pub = (topic, payload) => clientRef.current?.publish(topic, payload, { qos: 1 })

  // Gửi trạng thái thiết bị → irrigation/control/set
  // Key khớp DB_CONTROL layout TIA Portal (snapshot 11/5/2026):
  //   pumpForwardNuoc → DB 0.3 PumpForward_Nuoc → Q0.1 ON + Q0.0 PWM (tưới nước)
  //   pumpForwardPhan → DB 0.4 PumpForward_Phan → Q0.1 ON + Q0.0 PWM (tưới phân)
  //   pumpReverse     → DB 0.5 PumpReverse      → Q0.3 ON + Q0.2 PWM (bơm bồn)
  //   mixer           → DB 0.6 Mixer            → Q12.1 khuấy
  //   mode            → DB 0.7 AutoMode
  //   autoRun         → DB 1.0 AutoRun (byte 1!)
  //   valve1/2/3 KHÔNG gửi qua đây — dùng toggleValve() riêng
  const pubDevice = () => {
    const s = ctrl.current
    pub("irrigation/control/set", JSON.stringify({
      pumpForwardNuoc: s.irrigOn && s.irrigMode === "nuoc",  // DB 0.3
      pumpForwardPhan: s.irrigOn && s.irrigMode === "phan",  // DB 0.4
      pumpReverse:     s.fillTank,                           // DB 0.5 PumpReverse (manual ON/OFF)
      fillStart:       s.fillStart,                          // DB 1.1 FillStart (bơm theo ml)
      mixer:           s.khuayOn,                            // DB 0.6 → Q12.1
      pumpIrrigSpeed:  s.pumpIrrigSpeed,                     // offset 2 → Q0.0 PWM (chung nước+phân)
      pumpFillSpeed:   s.pumpFillSpeed,                      // offset 38 → Q0.2 PWM
      fillVolume:      s.fillVolume,                         // offset 52 → HSC I0.1
      mode:            s.activeMode,                         // DB 0.7 AUTO/MANUAL
      autoRun:         s.autoRun,                            // DB 1.0 AutoRun
    }))
  }

  // Gửi RIÊNG lịch trình → irrigation/schedule/set (không đụng ngưỡng)
  const pubSchedule = () => {
    pub("irrigation/schedule/set", JSON.stringify({
      irrigHour: parseInt(schedule.irrigHour) || 0,
      irrigMin:  parseInt(schedule.irrigMin)  || 0,
      irrigDur:  parseInt(schedule.irrigDur)  || 0,
      phanHour:  parseInt(schedule.phanHour)  || 0,
      phanMin:   parseInt(schedule.phanMin)   || 0,
      phanDur:   parseInt(schedule.phanDur)   || 0,
      tronHour:  parseInt(schedule.tronHour)  || 0,
      tronMin:   parseInt(schedule.tronMin)   || 0,
      tronDur:   parseInt(schedule.tronDur)   || 0,
    }))
  }

  // Gửi RIÊNG ngưỡng điều khiển → irrigation/thresholds/set (không đụng lịch trình)
  const pubThresholds = () => {
    pub("irrigation/thresholds/set", JSON.stringify({
      setHumidity: parseFloat(setpoints.humidity) || 0,
      setPH:       parseFloat(setpoints.ph)       || 0,
      setTDS:      parseFloat(setpoints.tds)      || 0,
      setPressure: parseFloat(setpoints.pressure) || 0,
      setN:        parseFloat(setpoints.n)        || 0,
      setP:        parseFloat(setpoints.p)        || 0,
      setK:        parseFloat(setpoints.k)        || 0,
    }))
  }

  // Bật/tắt van điện từ riêng lẻ → irrigation/zone{n}/valve/set
  const toggleValve = (zone, state) => {
    const key = VALVES.find(v => v.id === zone)?.key
    if (!key) return
    if (key === "vanNuoc")   setVanNuoc(state)
    if (key === "vanPhan")   setVanPhan(state)
    if (key === "vanLuong2") setVanLuong2(state)
    pub(`irrigation/zone${zone}/valve/set`, state ? "ON" : "OFF")
    // Lưu lịch sử van → Firebase
    addDoc(collection(db, "valve_history"), {
      zone,
      state: state ? "ON" : "OFF",
      timestamp: serverTimestamp(),
    }).catch(e => {
      console.error("❌ Firebase valve save:", e)
      setFbStatus("error")
      alert(`❌ Không thể lưu Firebase:\n${e.message}\n\nKiểm tra Firestore Security Rules tại Firebase Console.`)
    })
  }

  // ── Bơm tưới: ON / OFF / chọn chế độ ──────────────────────
  const irrigTurnOn  = () => {
    ctrl.current.irrigOn = true
    setIrrigOn(true)
    pubDevice()
  }
  const irrigTurnOff = () => {
    ctrl.current.irrigOn = false
    setIrrigOn(false)
    pubDevice()
  }
  const applyIrrigMode = (m) => {
    // m: "nuoc" | "phan"
    ctrl.current.irrigMode = m
    setIrrigModeState(m)
    pubDevice()
  }

  const stopAll = () => {
    ctrl.current.irrigOn   = false
    ctrl.current.khuayOn   = false
    ctrl.current.fillTank  = false
    ctrl.current.fillStart = false
    setIrrigOn(false); setKhuayOn(false); setFillActive(false)
    pubDevice()
  }

  // Tốc độ bơm — debounce 300ms, gửi topic riêng
  const setPumpIrrigSpeedFn = (v) => {
    ctrl.current.pumpIrrigSpeed = v; setPumpIrrigSpeed(v)
    clearTimeout(speedTimer1.current)
    speedTimer1.current = setTimeout(
      () => pub("irrigation/pump1/speed", String(v)),  // PumpIrrigSpeed offset 2
      300
    )
  }
  const setPumpFillSpeedFn = (v) => {
    ctrl.current.pumpFillSpeed = v; setPumpFillSpeed(v)
    clearTimeout(speedTimer2.current)
    speedTimer2.current = setTimeout(
      () => pub("irrigation/pump2/speed", String(v)),  // PumpFillSpeed offset 38
      300
    )
  }

  // Bơm nước vào bồn trộn phân theo mL (HSC pulse counting tại PLC)
  const startFill = () => {
    const vol = parseInt(fillVolume) || 0
    if (vol <= 0) return
    ctrl.current.fillStart  = true
    ctrl.current.fillVolume = vol
    setFillActive(true)
    pubDevice()
  }
  const stopFill = () => {
    ctrl.current.fillStart  = false
    ctrl.current.fillVolume = 0
    setFillActive(false)
    pubDevice()
  }

  const startAuto = () => {
    const missing = []
    if (!(parseFloat(setpoints.humidity)  > 0)) missing.push("Ngưỡng độ ẩm đất")
    if (!(parseFloat(setpoints.ph)        > 0)) missing.push("Ngưỡng pH")
    if (!(parseFloat(setpoints.tds)       > 0)) missing.push("Ngưỡng TDS nước")
    if (!(parseFloat(setpoints.pressure)  > 0)) missing.push("Ngưỡng áp suất")
    const hasSchedule = parseInt(schedule.irrigDur) > 0
                     || parseInt(schedule.phanDur)  > 0
                     || parseInt(schedule.tronDur)  > 0
    if (!hasSchedule) missing.push("Lịch trình (thời lượng đều bằng 0)")
    if (missing.length > 0) { setAutoWarning(missing); return }
    setAutoWarning([])
    ctrl.current.autoRun = true; setAutoRun(true); pubDevice()
  }
  const stopAuto  = () => { ctrl.current.autoRun = false; setAutoRun(false); setAutoWarning([]); pubDevice() }

  const switchMode = (m) => {
    ctrl.current.activeMode = m
    if (m === "MANUAL") {
      ctrl.current.autoRun = false
      // Reset tất cả khi chuyển sang MANUAL
      ctrl.current.irrigOn = false; ctrl.current.khuayOn = false; ctrl.current.fillTank = false; ctrl.current.fillStart = false
      setIrrigOn(false); setKhuayOn(false); setFillActive(false)
      setAutoRun(false)
    }
    setActiveMode(m); setSelectedMode(m)
    pubDevice()
  }

  const fmt = (v, dec = 1) =>
    v !== null && v !== undefined ? (typeof v === "number" ? v.toFixed(dec) : v) : "—"

  // ── Render ────────────────────────────────────────────────────
  return (
    <div style={{
      minHeight: "100vh",
      background: "#f1f5f9",
      fontFamily: "'Segoe UI',system-ui,sans-serif",
      color: "#1e293b",
    }}>
      <style>{`
        @keyframes spin  { to { transform: rotate(360deg) } }
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.35} }
        * { -webkit-tap-highlight-color: transparent; box-sizing: border-box; }
        input[type=number]::-webkit-outer-spin-button,
        input[type=number]::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
        input[type=number] { -moz-appearance: textfield; }
      `}</style>

      {/* ══ HEADER ══ */}
      <header style={{
        background: "linear-gradient(135deg,#10b981,#059669)",
        height: isMobile ? 52 : 58,
        display: "flex", alignItems: "center", justifyContent: "space-between",
        padding: isMobile ? "0 16px" : "0 24px",
        boxShadow: "0 2px 8px rgba(16,185,129,.3)",
        position: "sticky", top: 0, zIndex: 100,
      }}>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <div style={{ width:34,height:34,borderRadius:10,background:"rgba(255,255,255,.2)",
            display:"flex",alignItems:"center",justifyContent:"center",fontSize:18 }}>🌿</div>
          <div>
            <div style={{ fontWeight:700, fontSize:isMobile?13:15, color:"#fff" }}>
              {isMobile ? "Hệ thống tưới" : "Hệ thống tưới tự động"}
            </div>
            {!isMobile && (
              <div style={{ fontSize:11, color:"rgba(255,255,255,.75)" }}>
                {userEmail} · <b>{userRole}</b>
              </div>
            )}
          </div>
        </div>

        {/* Desktop tabs */}
        {!isMobile && (
          <div style={{ display:"flex", gap:2, background:"rgba(255,255,255,.15)", borderRadius:10, padding:3 }}>
            {TABS.map(t => (
              <button key={t.id} onClick={() => setTab(t.id)} style={{
                padding:"7px 16px", borderRadius:8, border:"none", cursor:"pointer",
                fontSize:12, fontWeight:600, transition:"all .15s",
                background: tab === t.id ? "#fff" : "transparent",
                color:       tab === t.id ? "#10b981" : "rgba(255,255,255,.85)",
                boxShadow:   tab === t.id ? "0 1px 4px rgba(0,0,0,.12)" : "none",
              }}>{t.icon} {t.label}</button>
            ))}
          </div>
        )}

        <div style={{ display:"flex", gap:8, alignItems:"center" }}>
          {/* Firebase save status */}
          {!isMobile && fbStatus && (
            <div title={fbStatus === "ok" ? `Lưu Firebase lúc ${fbLastTs}` : "Lỗi lưu Firebase — xem Console"}
              style={{ display:"flex",alignItems:"center",gap:5,padding:"4px 10px",borderRadius:16,
                border:"1px solid rgba(255,255,255,.3)",
                background: fbStatus === "ok" ? "rgba(255,255,255,.15)" : "rgba(239,68,68,.4)" }}>
              <div style={{ width:7,height:7,borderRadius:"50%",
                background: fbStatus === "ok" ? "#a7f3d0" : "#fca5a5",
                boxShadow:  fbStatus === "ok" ? "0 0 6px #a7f3d0" : "none" }}/>
              <span style={{ fontSize:11,fontWeight:600,color:"#fff" }}>
                {fbStatus === "ok" ? `Firebase ${fbLastTs}` : "Firebase ❌"}
              </span>
            </div>
          )}
          {/* MQTT connection status */}
          <div style={{ display:"flex",alignItems:"center",gap:6,padding:"4px 10px",borderRadius:16,
            border:"1px solid rgba(255,255,255,.3)",background:"rgba(255,255,255,.15)" }}>
            <div style={{ width:7,height:7,borderRadius:"50%",
              background: connected ? "#fff" : "#fca5a5",
              boxShadow: connected ? "0 0 6px #fff" : "none" }}/>
            {!isMobile && (
              <span style={{ fontSize:11,fontWeight:600,color:"#fff" }}>
                {connected ? "Online" : "Offline"}
              </span>
            )}
          </div>
          {!isMobile && userRole === "admin" && (
            <button onClick={() => navigate("/admin")} style={{
              padding:"6px 12px",borderRadius:8,cursor:"pointer",fontSize:12,fontWeight:600,
              border:"1px solid rgba(255,255,255,.3)",background:"rgba(255,255,255,.15)",color:"#fff" }}>
              ⚙ Admin
            </button>
          )}
          <button onClick={async () => { await signOut(auth); navigate("/login") }} style={{
            padding:"6px 12px",borderRadius:8,cursor:"pointer",fontSize:12,fontWeight:600,
            border:"1px solid rgba(255,255,255,.3)",background:"rgba(255,255,255,.15)",color:"#fff" }}>
            {isMobile ? "↩" : "Đăng xuất"}
          </button>
        </div>
      </header>

      {/* ══ PIPE BURST ALERT BANNER ══ */}
      {plcStatus.pipeBurst && (
        <div style={{
          position:"sticky", top: isMobile ? 52 : 58, zIndex:200,
          background:"linear-gradient(90deg,#dc2626,#ef4444)",
          color:"#fff", padding:"10px 20px",
          display:"flex", alignItems:"center", gap:12, flexWrap:"wrap",
          boxShadow:"0 4px 16px rgba(239,68,68,.5)",
          animation:"pulse 1s ease-in-out infinite",
        }}>
          <span style={{ fontSize:22 }}>🚨</span>
          <div style={{ flex:1, minWidth:200 }}>
            <div style={{ fontWeight:900, fontSize:14, letterSpacing:.5 }}>
              PHÁT HIỆN VỠ ĐƯỜNG ỐNG — TẤT CẢ ĐÃ DỪNG KHẨN CẤP
            </div>
            <div style={{ fontSize:11, opacity:.9 }}>
              Kiểm tra và sửa đường ống, sau đó nhấn Reset để khôi phục hệ thống.
            </div>
          </div>
          <button
            onClick={() => pub("irrigation/alarm/reset", JSON.stringify({ reset: true }))}
            style={{
              padding:"8px 18px", borderRadius:99, border:"2px solid #fff",
              background:"rgba(255,255,255,0.15)", color:"#fff",
              fontWeight:800, fontSize:13, cursor:"pointer",
              backdropFilter:"blur(4px)", flexShrink:0,
              transition:"background .2s",
            }}
            onMouseEnter={e => e.currentTarget.style.background="rgba(255,255,255,0.3)"}
            onMouseLeave={e => e.currentTarget.style.background="rgba(255,255,255,0.15)"}
          >
            🔧 Đã sửa — Reset cảnh báo
          </button>
        </div>
      )}

      {/* ══ PHYSICAL MANUAL BANNER ══ */}
      {plcStatus.physManual && (
        <div style={{
          position:"sticky", top: isMobile ? 52 : 58, zIndex:199,
          background:"linear-gradient(90deg,#d97706,#f59e0b)",
          color:"#fff", padding:"8px 20px",
          display:"flex", alignItems:"center", gap:12,
        }}>
          <span style={{ fontSize:18 }}>🔧</span>
          <div>
            <div style={{ fontWeight:800, fontSize:13 }}>Đang điều khiển bằng nút vật lý</div>
            <div style={{ fontSize:11, opacity:.9 }}>Web bị tạm dừng — nhả nút Manual để web điều khiển lại</div>
          </div>
        </div>
      )}

      {/* ══ MAIN ══ */}
      <main style={{
        padding: isMobile ? "12px" : "20px 24px",
        maxWidth: 1400, margin: "0 auto",
        paddingBottom: isMobile ? 80 : undefined,
      }}>

        {/* ══ TAB: TỔNG QUAN ══ */}
        {tab === "overview" && (
          <div style={{ display:"flex", flexDirection:"column", gap:12 }}>

            {/* Hàng 1 — metric cards */}
            <div style={{ display:"grid", gridTemplateColumns: isMobile ? "repeat(3,1fr)" : "repeat(6,1fr)", gap:10 }}>
              {[
                { icon:"💧", label:"Độ ẩm",      value:fmt(sensors.humidity),     unit:"%",     color:moistureColor(sensors.humidity),
                  sub: sensors.humidity===null?"—": sensors.humidity<40?"Khô":sensors.humidity<65?"TB":"Tốt" },
                { icon:"🌡", label:"Nhiệt độ",    value:fmt(sensors.temperature),  unit:"°C",    color:"#f59e0b", sub:"Không khí" },
                { icon:"🧪", label:"Độ pH",        value:fmt(sensors.ph),           unit:"",      color:phColor(sensors.ph),
                  sub: sensors.ph===null?"—": sensors.ph<5.5?"Chua":sensors.ph>7.5?"Kiềm":"Tốt" },
                { icon:"⚡", label:"Dẫn điện",    value:fmt(sensors.conductivity), unit:"mS/cm", color:"#6366f1", sub:"EC đất" },
                { icon:"💨", label:"Áp suất",     value:fmt(sensors.pressure),     unit:"bar",   color:"#0ea5e9", sub:"Hệ thống" },
                { icon:"🔵", label:"Phao nước",   value: sensors.float_switch?"Cao":"Thấp", unit:"", color: sensors.float_switch?"#10b981":"#ef4444",
                  sub: sensors.float_switch?"Bồn đầy":"Bồn cạn" },
              ].map(r => (
                <div key={r.label} style={{ ...card, padding: isMobile ? "12px" : "16px 18px" }}>
                  <div style={{ display:"flex", justifyContent:"space-between", alignItems:"start", marginBottom:8 }}>
                    <div style={{ fontSize:isMobile?9:10, fontWeight:700, color:"#94a3b8", textTransform:"uppercase", letterSpacing:.5 }}>{r.label}</div>
                    <span style={{ fontSize:isMobile?15:18 }}>{r.icon}</span>
                  </div>
                  <div style={{ fontSize:isMobile?18:24, fontWeight:800, color:r.color, lineHeight:1.1 }}>
                    {r.value}<span style={{ fontSize:isMobile?9:11, color:"#94a3b8", fontWeight:500, marginLeft:2 }}>{r.unit}</span>
                  </div>
                  <div style={{ fontSize:isMobile?9:11, color:"#94a3b8", marginTop:4 }}>{r.sub}</div>
                </div>
              ))}
            </div>

            {/* Hàng 2 — gauge + thiết bị + NPK */}
            <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "2fr 1.2fr 1fr", gap:12 }}>

              {/* Gauge độ ẩm */}
              <div style={{ ...card, padding: isMobile ? 16 : 24 }}>
                <SectionTitle>💧 Độ ẩm đất — thời gian thực</SectionTitle>
                <div style={{ display:"flex", alignItems:"center", gap: isMobile ? 16 : 32, flexWrap: isMobile ? "wrap" : "nowrap" }}>
                  <div style={{ textAlign:"center", flexShrink:0 }}>
                    <div style={{ fontSize: isMobile ? 52 : 72, fontWeight:900, lineHeight:1, color:moistureColor(sensors.humidity) }}>
                      {sensors.humidity !== null ? sensors.humidity.toFixed(1) : "—"}
                    </div>
                    <div style={{ fontSize: isMobile ? 16 : 22, color:"#94a3b8", marginTop:2 }}>%</div>
                    <div style={{ marginTop:8, padding:"4px 14px", borderRadius:99, display:"inline-block",
                      background: sensors.humidity===null?"#f1f5f9": sensors.humidity<40?"#fee2e2": sensors.humidity<65?"#fef9c3":"#dcfce7",
                      color: sensors.humidity===null?"#94a3b8": sensors.humidity<40?"#991b1b": sensors.humidity<65?"#854d0e":"#166534",
                      fontSize:11, fontWeight:700 }}>
                      {sensors.humidity===null?"Chờ dữ liệu": sensors.humidity<40?"⚠ Khô — cần tưới": sensors.humidity<65?"〰 Trung bình":"✓ Độ ẩm tốt"}
                    </div>
                  </div>
                  <div style={{ flex:1, minWidth:0, width: isMobile ? "100%" : undefined }}>
                    <div style={{ display:"flex", justifyContent:"space-between", fontSize:11, color:"#94a3b8", marginBottom:8 }}>
                      <span>Khô hạn</span><span>Tối ưu</span>
                    </div>
                    <div style={{ background:"#f1f5f9", borderRadius:99, height:16, overflow:"hidden", marginBottom:6 }}>
                      <div style={{ height:"100%", borderRadius:99, maxWidth:"100%",
                        width:`${Math.min(sensors.humidity??0,100)}%`,
                        background:"linear-gradient(90deg,#ef4444,#f59e0b 40%,#10b981 75%)",
                        transition:"width .8s ease" }}/>
                    </div>
                    <div style={{ display:"flex", justifyContent:"space-between", fontSize:10, color:"#cbd5e1" }}>
                      <span>0%</span><span>40%</span><span>65%</span><span>100%</span>
                    </div>
                    <div style={{ marginTop:14, display:"grid", gridTemplateColumns:"1fr 1fr", gap:8 }}>
                      {[
                        { label:"Nhiệt độ", value:`${fmt(sensors.temperature)} °C`, color:"#f59e0b" },
                        { label:"pH",        value:`${fmt(sensors.ph)} pH`,          color:phColor(sensors.ph) },
                        { label:"Áp suất",  value:`${fmt(sensors.pressure)} bar`,   color:"#0ea5e9" },
                        { label:"EC",        value:`${fmt(sensors.conductivity)} mS/cm`, color:"#6366f1" },
                      ].map(m => (
                        <div key={m.label} style={{ background:"#f8fafc", borderRadius:10, padding:"8px 12px", border:"1px solid #f1f5f9" }}>
                          <div style={{ fontSize:10, color:"#94a3b8", marginBottom:2 }}>{m.label}</div>
                          <div style={{ fontSize:13, fontWeight:700, color:m.color }}>{m.value}</div>
                        </div>
                      ))}
                    </div>
                    <div style={{ marginTop:10, fontSize:11, color:"#94a3b8" }}>
                      Cập nhật: <b style={{ color:"#64748b" }}>{sensors.timestamp ?? "—"}</b>
                    </div>
                  </div>
                </div>
              </div>

              {/* Trạng thái thiết bị */}
              <div style={{ ...card, padding: isMobile ? 16 : 22 }}>
                <SectionTitle>⚙ Trạng thái thiết bị</SectionTitle>
                {[
                  { icon:"🔌", label:"MQTT",              ok:connected,                    okT:"Online",      failT:"Offline"   },
                  { icon:"🤖", label:"Chế độ",             ok:activeMode==="AUTO",          okT:"Tự động",     failT:"Thủ công"  },
                  { icon:"▶",  label:"Chu trình AUTO",     ok:autoRun,                      okT:"Đang chạy",   failT:"Chờ"       },
                  { icon:"💧", label:"Bơm tưới (Q0.0)",    ok:irrigOn||plcStatus.irrigRunning||plcStatus.phanRunning,
                                                                                             okT:"Chạy",        failT:"Dừng"      },
                  { icon:"🌊", label:"Chế độ tưới",        ok:irrigMode==="phan"||plcStatus.phanRunning,
                                                                                             okT:"Tưới phân",   failT:"Tưới nước" },
                  { icon:"💦", label:"Bơm vào bồn (Q0.1)", ok:fillActive,                   okT:"Đang bơm",    failT:"Dừng"      },
                  { icon:"🌀", label:"Khuấy trộn (Q0.5)",  ok:khuayOn||plcStatus.tronRunning, okT:"Quay",      failT:"Dừng"      },
                  { icon:"🚰", label:"Van nước (Q0.2)",    ok:(irrigOn&&irrigMode==="nuoc")||plcStatus.irrigRunning||fillActive,
                                                                                             okT:"Mở",          failT:"Đóng"      },
                  { icon:"🌿", label:"Van phân (Q0.3)",    ok:(irrigOn&&irrigMode==="phan")||plcStatus.phanRunning,
                                                                                             okT:"Mở",          failT:"Đóng"      },
                  { icon:"⬛", label:"Van lượng 2 (Q0.4)", ok:(irrigOn||plcStatus.irrigRunning||plcStatus.phanRunning)&&!fillActive,
                                                                                             okT:"Mở",          failT:"Đóng"      },
                  { icon:"🔵", label:"Phao nước",           ok:sensors.float_switch,         okT:"Bồn đầy",     failT:"Bồn cạn"   },
                ].map(r => (
                  <div key={r.label} style={{ display:"flex", alignItems:"center", justifyContent:"space-between",
                    padding:"6px 0", borderBottom:"1px solid #f8fafc" }}>
                    <span style={{ fontSize:12, display:"flex", gap:7, alignItems:"center" }}>
                      <span style={{ width:18, textAlign:"center" }}>{r.icon}</span>
                      <span style={{ color:"#475569" }}>{r.label}</span>
                    </span>
                    <span style={{ fontSize:11, fontWeight:700, padding:"2px 10px", borderRadius:99, whiteSpace:"nowrap",
                      background:r.ok?"#dcfce7":"#f1f5f9", color:r.ok?"#166534":"#94a3b8" }}>
                      {r.ok ? r.okT : r.failT}
                    </span>
                  </div>
                ))}
              </div>

              {/* Dinh dưỡng NPK */}
              <div style={{ ...card, padding: isMobile ? 16 : 22 }}>
                <SectionTitle>🌱 Dinh dưỡng đất</SectionTitle>
                {[
                  { icon:"🟢", label:"Nitơ (N)",      value:fmt(sensors.nitrogen),   unit:"mg/kg", color:"#10b981" },
                  { icon:"🔴", label:"Phốt-pho (P)",  value:fmt(sensors.phosphorus), unit:"mg/kg", color:"#ef4444" },
                  { icon:"🟡", label:"Kali (K)",       value:fmt(sensors.potassium),  unit:"mg/kg", color:"#f59e0b" },
                  { icon:"🌊", label:"Độ mặn",         value:fmt(sensors.salinity),   unit:"ppt",   color:"#0ea5e9" },
                  { icon:"🪨", label:"TDS đất",         value:fmt(sensors.tds_soil),   unit:"ppm",   color:"#8b5cf6" },
                  { icon:"💦", label:"TDS nước",        value:fmt(sensors.tds_water),  unit:"ppm",   color:"#06b6d4" },
                ].map(r => (
                  <div key={r.label} style={{ display:"flex", alignItems:"center", justifyContent:"space-between",
                    padding:"8px 0", borderBottom:"1px solid #f8fafc" }}>
                    <span style={{ fontSize:12, display:"flex", gap:7, alignItems:"center" }}>
                      <span>{r.icon}</span>
                      <span style={{ color:"#475569" }}>{r.label}</span>
                    </span>
                    <span style={{ fontSize:13, fontWeight:700, color:r.color }}>
                      {r.value} <span style={{ fontSize:10, fontWeight:400, color:"#94a3b8" }}>{r.unit}</span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ══ TAB: ĐIỀU KHIỂN ══ */}
        {tab === "control" && (
          <div style={{ display:"flex", flexDirection:"column", gap:12 }}>

            {/* Thanh chế độ */}
            <div style={{ ...card, padding: isMobile ? "12px 14px" : "12px 20px" }}>
              <div style={{ display:"flex", alignItems:"center", gap:10, flexWrap:"wrap" }}>
                <span style={{ fontSize:11, fontWeight:700, color:"#94a3b8", letterSpacing:.5 }}>CHẾ ĐỘ</span>
                <div style={{ display:"flex", gap:6 }}>
                  {[
                    { m:"AUTO",   label:"🤖 Tự động", activeColor:"linear-gradient(135deg,#10b981,#059669)" },
                    { m:"MANUAL", label:"🖐 Thủ công", activeColor:"linear-gradient(135deg,#6366f1,#4f46e5)" },
                  ].map(({ m, label, activeColor }) => (
                    <button key={m} onClick={() => switchMode(m)} style={{
                      padding: isMobile ? "9px 16px" : "8px 18px",
                      borderRadius:99, border:"none", cursor:"pointer",
                      fontWeight:700, fontSize:12, transition:"all .2s",
                      background: activeMode===m ? activeColor : "#f1f5f9",
                      color: activeMode===m ? "#fff" : "#94a3b8",
                      boxShadow: activeMode===m ? "0 2px 10px rgba(0,0,0,.18)" : "none",
                    }}>{label}</button>
                  ))}
                </div>

                {activeMode === "AUTO" && (<>
                  <div style={{ width:1, height:28, background:"#e2e8f0", flexShrink:0 }}/>
                  <button onClick={startAuto} disabled={autoRun} style={{
                    padding: isMobile ? "9px 18px" : "8px 20px",
                    borderRadius:99, border:"none", cursor: autoRun?"not-allowed":"pointer",
                    fontWeight:700, fontSize:12, transition:"all .2s",
                    background: autoRun ? "#bbf7d0" : "linear-gradient(135deg,#10b981,#059669)",
                    color: autoRun ? "#166534" : "#fff",
                    opacity: autoRun ? .7 : 1,
                  }}>▶ Bắt đầu</button>
                  <button onClick={stopAuto} disabled={!autoRun} style={{
                    padding: isMobile ? "9px 18px" : "8px 20px",
                    borderRadius:99, border:"none", cursor: !autoRun?"not-allowed":"pointer",
                    fontWeight:700, fontSize:12, transition:"all .2s",
                    background: !autoRun ? "#fee2e2" : "linear-gradient(135deg,#ef4444,#dc2626)",
                    color: !autoRun ? "#fca5a5" : "#fff",
                    opacity: !autoRun ? .7 : 1,
                  }}>■ Dừng</button>
                  {/* Trạng thái tổng */}
                  <div style={{ display:"flex", alignItems:"center", gap:6,
                    padding:"5px 12px", borderRadius:20,
                    background: autoRun ? "#f0fdf4" : "#f8fafc",
                    border: `1px solid ${autoRun ? "#a7f3d0" : "#e2e8f0"}` }}>
                    <div style={{ width:8,height:8,borderRadius:"50%",
                      background: autoRun ? "#10b981" : "#e2e8f0",
                      boxShadow: autoRun ? "0 0 7px #10b981" : "none",
                      animation: autoRun ? "pulse 1.4s ease-in-out infinite" : "none" }}/>
                    <span style={{ fontSize:12, fontWeight:700, color: autoRun?"#065f46":"#94a3b8" }}>
                      {autoRun ? "Đang chạy tự động" : "Chưa khởi động"}
                    </span>
                  </div>
                  {/* Badge chuỗi đang chạy (từ PLC DB9) */}
                  {autoRun && (
                    <div style={{ display:"flex", gap:5, flexWrap:"wrap" }}>
                      {[
                        { on: plcStatus.irrigRunning, label:"💧 Tưới nước",  color:"#0ea5e9" },
                        { on: plcStatus.phanRunning,  label:"🌱 Bơm phân",   color:"#10b981" },
                        { on: plcStatus.tronRunning,  label:"⚙ Trộn phân",  color:"#f59e0b" },
                      ].map(r => r.on && (
                        <span key={r.label} style={{ fontSize:11, fontWeight:700,
                          padding:"3px 10px", borderRadius:99,
                          background:`${r.color}18`, color:r.color,
                          border:`1px solid ${r.color}40`,
                          animation:"pulse 1.4s ease-in-out infinite" }}>
                          {r.label}
                        </span>
                      ))}
                    </div>
                  )}
                </>)}

                {activeMode === "MANUAL" && !isMobile && (<>
                  <div style={{ width:1, height:28, background:"#e2e8f0" }}/>
                  {[
                    { label:"Bơm tưới",  on:irrigOn,                              color:"#0ea5e9" },
                    { label:"Tưới phân", on:irrigOn && irrigMode==="phan",         color:"#10b981" },
                    { label:"Khuấy",     on:khuayOn,                              color:"#f59e0b" },
                    { label:"Bơm bồn",   on:fillActive,                           color:"#6366f1" },
                  ].map(r => (
                    <div key={r.label} style={{ display:"flex", alignItems:"center", gap:5 }}>
                      <div style={{ width:8,height:8,borderRadius:"50%",
                        background: r.on ? r.color : "#e2e8f0",
                        boxShadow: r.on ? `0 0 7px ${r.color}` : "none", transition:"all .3s" }}/>
                      <span style={{ fontSize:11,fontWeight:600, color: r.on ? r.color : "#cbd5e1" }}>{r.label}</span>
                    </div>
                  ))}
                </>)}
              </div>
            </div>

            {/* AUTO section */}
            {activeMode === "AUTO" && (<>

              {/* Banner trạng thái AUTO */}
              <div style={{ ...card, padding: isMobile ? 16 : 24,
                background: autoRun ? "linear-gradient(135deg,#f0fdf4,#dcfce7)" : "linear-gradient(135deg,#f8fafc,#f1f5f9)",
                border: `2px solid ${autoRun ? "#a7f3d0" : "#e2e8f0"}` }}>
                <div style={{ display:"flex", alignItems:"center", gap:16, flexWrap:"wrap" }}>
                  <div style={{ fontSize: isMobile ? 36 : 48,
                    animation: autoRun ? "spin 3s linear infinite" : "none" }}>
                    {autoRun ? "⚙" : "🤖"}
                  </div>
                  <div style={{ flex:1, minWidth:180 }}>
                    <div style={{ fontSize: isMobile ? 15 : 18, fontWeight:800,
                      color: autoRun ? "#065f46" : "#64748b", marginBottom:4 }}>
                      {autoRun ? "Hệ thống đang chạy tự động" : "Chế độ tự động — chưa khởi động"}
                    </div>
                    <div style={{ fontSize:12, color:"#94a3b8" }}>
                      {autoRun
                        ? "PLC điều khiển bơm theo lịch trình và ngưỡng cảm biến."
                        : "Nhấn ▶ Bắt đầu để PLC chạy chu trình theo lịch."}
                    </div>
                    {/* Badge chu trình đang chạy */}
                    {autoRun && (
                      <div style={{ display:"flex", gap:5, flexWrap:"wrap", marginTop:8 }}>
                        {[
                          { on: plcStatus.irrigRunning, label:"💧 Tưới nước",   color:"#0ea5e9" },
                          { on: plcStatus.phanRunning,  label:"🌿 Tưới phân",   color:"#10b981" },
                          { on: plcStatus.tronRunning,  label:"🌀 Khuấy trộn", color:"#f59e0b" },
                        ].map(r => r.on && (
                          <span key={r.label} style={{ fontSize:11, fontWeight:700,
                            padding:"3px 10px", borderRadius:99,
                            background:`${r.color}18`, color:r.color,
                            border:`1px solid ${r.color}40`,
                            animation:"pulse 1.4s ease-in-out infinite" }}>
                            {r.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div style={{ display:"flex", gap:8, flexShrink:0, flexWrap:"wrap" }}>
                    <button onClick={startAuto} disabled={autoRun} style={{
                      padding: isMobile?"10px 18px":"12px 24px",
                      borderRadius:99, border:"none",
                      cursor: autoRun?"not-allowed":"pointer", fontWeight:700, fontSize:13,
                      background: autoRun ? "#bbf7d0" : "linear-gradient(135deg,#10b981,#059669)",
                      color: autoRun ? "#166534" : "#fff",
                      opacity: autoRun ? .6 : 1,
                    }}>▶ Bắt đầu AUTO</button>
                    <button onClick={stopAuto} disabled={!autoRun} style={{
                      padding: isMobile?"10px 18px":"12px 24px",
                      borderRadius:99, border:"none",
                      cursor: !autoRun?"not-allowed":"pointer", fontWeight:700, fontSize:13,
                      background: !autoRun ? "#fee2e2" : "linear-gradient(135deg,#ef4444,#dc2626)",
                      color: !autoRun ? "#fca5a5" : "#fff",
                      opacity: !autoRun ? .6 : 1,
                    }}>■ Dừng AUTO</button>
                    <button onClick={() => switchMode("MANUAL")} style={{
                      padding: isMobile?"10px 16px":"12px 20px",
                      borderRadius:99, border:"2px solid #6366f1", background:"#fff",
                      color:"#6366f1", fontWeight:700, fontSize:13, cursor:"pointer",
                    }}>🖐 Manual</button>
                  </div>
                </div>
              </div>

              {/* Cảnh báo chưa cấu hình */}
              {autoWarning.length > 0 && (
                <div style={{
                  borderRadius:14, border:"2px solid #fbbf24",
                  background:"linear-gradient(135deg,#fffbeb,#fef3c7)",
                  padding:"14px 18px", display:"flex", gap:12, alignItems:"flex-start",
                }}>
                  <span style={{ fontSize:22, flexShrink:0 }}>⚠️</span>
                  <div>
                    <div style={{ fontWeight:800, fontSize:14, color:"#92400e", marginBottom:6 }}>
                      Không thể bật AUTO — chưa cấu hình đủ:
                    </div>
                    <ul style={{ margin:0, paddingLeft:18 }}>
                      {autoWarning.map(w => (
                        <li key={w} style={{ fontSize:13, color:"#b45309", marginBottom:2 }}>{w}</li>
                      ))}
                    </ul>
                    <div style={{ fontSize:12, color:"#92400e", marginTop:8 }}>
                      Vui lòng điền đầy đủ ngưỡng điều khiển và lịch trình bên dưới, sau đó thử lại.
                    </div>
                  </div>
                </div>
              )}

              {/* Bơm nước vào bồn trộn phân */}
              <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
                <SectionTitle>🪣 Bơm nước vào bồn trộn phân</SectionTitle>

                {/* Sub-card — cùng style với schedule items bên dưới */}
                <div style={{
                  borderRadius:14, border:"1.5px solid #bfdbfe",
                  background:"#eff6ff", padding:"14px 16px",
                }}>
                  {/* Header */}
                  <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:14 }}>
                    <div style={{ width:40, height:40, borderRadius:12, background:"#0ea5e9",
                      flexShrink:0, display:"flex", alignItems:"center",
                      justifyContent:"center", fontSize:20 }}>💧</div>
                    <div style={{ flex:1, minWidth:0 }}>
                      <div style={{ fontWeight:700, fontSize:13, color:"#1e293b" }}>Bơm nước vào bồn</div>
                      <div style={{ fontSize:10, color:"#94a3b8" }}>PLC tự dừng khi đếm đủ xung HSC (I1.0) · I0.4 ngoài thực địa</div>
                    </div>
                    {/* Trạng thái pill */}
                    <div style={{ flexShrink:0, display:"flex", alignItems:"center", gap:5,
                      padding:"3px 10px", borderRadius:99,
                      background: fillActive ? "#0ea5e918" : "#f1f5f9",
                      border: `1px solid ${fillActive ? "#0ea5e940" : "#e2e8f0"}` }}>
                      <div style={{ width:7, height:7, borderRadius:"50%",
                        background: fillActive ? "#0ea5e9" : "#cbd5e1",
                        boxShadow: fillActive ? "0 0 6px #0ea5e9" : "none",
                        animation: fillActive ? "pulse 1s ease-in-out infinite" : "none" }}/>
                      <span style={{ fontSize:11, fontWeight:700,
                        color: fillActive ? "#0ea5e9" : "#94a3b8" }}>
                        {fillActive ? "Đang bơm" : "Chờ"}
                      </span>
                    </div>
                  </div>

                  {/* Nhập mL */}
                  <div style={{ marginBottom:8 }}>
                    <div style={{ fontSize:10, fontWeight:700, color:"#64748b",
                      marginBottom:4, letterSpacing:.4 }}>LƯỢNG NƯỚC CẦN BƠM</div>
                    <div style={{ display:"flex", alignItems:"center", gap:6,
                      background:"#fff", borderRadius:10, padding:"8px 10px",
                      border:"1px solid #e2e8f0" }}>
                      <input
                        type="number" min="0" max="9999"
                        value={fillVolume}
                        onChange={e => setFillVolume(e.target.value)}
                        disabled={fillActive}
                        placeholder="0"
                        style={{ flex:1, fontSize:22, fontWeight:900, border:"none",
                          outline:"none", background:"transparent",
                          textAlign:"center", color:"#0ea5e9" }}
                      />
                      <span style={{ fontSize:11, color:"#94a3b8", fontWeight:600 }}>mL</span>
                    </div>
                  </div>

                  {/* Preset nhanh */}
                  <div style={{ display:"grid", gridTemplateColumns:"repeat(4,1fr)", gap:6, marginBottom:12 }}>
                    {[100, 250, 500, 1000].map(v => {
                      const sel = parseInt(fillVolume) === v
                      return (
                        <button key={v}
                          onClick={() => !fillActive && setFillVolume(String(v))}
                          disabled={fillActive}
                          style={{
                            padding:"7px 0", borderRadius:8, border:"none",
                            cursor: fillActive ? "not-allowed" : "pointer",
                            fontSize:11, fontWeight:700, transition:"all .15s",
                            background: sel ? "#0ea5e9" : "#fff",
                            color:       sel ? "#fff"    : "#64748b",
                            boxShadow:   sel ? "0 2px 6px rgba(14,165,233,.3)" : "none",
                            opacity: fillActive ? .5 : 1,
                            border: `1px solid ${sel ? "#0ea5e9" : "#e2e8f0"}`,
                          }}>
                          {v >= 1000 ? "1 L" : `${v} mL`}
                        </button>
                      )
                    })}
                  </div>

                  {/* Summary chip — cùng style schedule */}
                  <div style={{ marginBottom:12, padding:"6px 10px", borderRadius:9,
                    textAlign:"center", background:"#fff", border:"1.5px solid #bfdbfe",
                    fontSize:13, fontWeight:800, color:"#0ea5e9" }}>
                    💧 {fillVolume || 0} mL
                    <span style={{ fontSize:11, fontWeight:500, color:"#94a3b8" }}>
                      &nbsp;·&nbsp;{fillActive ? "Đang bơm vào bồn..." : "Sẵn sàng"}
                    </span>
                  </div>

                  {/* Nút action — cùng chiều rộng primaryBtn */}
                  <button
                    onClick={fillActive ? stopFill : startFill}
                    disabled={!fillActive && (!fillVolume || parseInt(fillVolume) <= 0)}
                    style={{
                      width:"100%", padding:"13px 0", borderRadius:12, border:"none",
                      cursor: (!fillActive && (!fillVolume || parseInt(fillVolume) <= 0))
                        ? "not-allowed" : "pointer",
                      fontWeight:700, fontSize:14, transition:"all .2s",
                      background: fillActive
                        ? "linear-gradient(135deg,#ef4444,#dc2626)"
                        : "linear-gradient(135deg,#0ea5e9,#0284c7)",
                      color:"#fff",
                      opacity: (!fillActive && (!fillVolume || parseInt(fillVolume) <= 0)) ? .35 : 1,
                      boxShadow: fillActive
                        ? "0 2px 8px rgba(239,68,68,.3)"
                        : "0 2px 8px rgba(14,165,233,.3)",
                    }}>
                    {fillActive ? "■ Dừng bơm" : "▶ Bắt đầu bơm"}
                  </button>
                </div>
              </div>

            </>)}

            {/* MANUAL devices */}
            {activeMode === "MANUAL" && (
              <div style={{
                display:"flex", flexDirection:"column", gap:12,
                opacity: (plcStatus.physManual || plcStatus.pipeBurst) ? 0.4 : 1,
                pointerEvents: (plcStatus.physManual || plcStatus.pipeBurst) ? "none" : "auto",
                transition: "opacity .3s",
              }}>

                {/* ── Card 1: Bơm tưới (Q0.0 PWM) ── */}
                <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
                  <SectionTitle>💧 Bơm tưới — Q0.0 PWM</SectionTitle>
                  <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap:14 }}>

                    {/* Cột trái: ON/OFF + chọn chế độ */}
                    <div>
                      {/* ON / OFF */}
                      <div style={{ fontSize:10, fontWeight:700, color:"#64748b", marginBottom:6, letterSpacing:.4 }}>BẬT / TẮT BƠM</div>
                      <div style={{ display:"flex", gap:8, marginBottom:14 }}>
                        <button onClick={irrigTurnOn} style={{
                          flex:1, padding:"12px 0", borderRadius:10, border:"none", cursor:"pointer",
                          fontWeight:700, fontSize:13, transition:"all .2s",
                          background: irrigOn ? "linear-gradient(135deg,#0ea5e9,#0284c7)" : "#e2e8f0",
                          color: irrigOn ? "#fff" : "#94a3b8",
                          boxShadow: irrigOn ? "0 2px 8px rgba(14,165,233,.35)" : "none",
                        }}>● Bật bơm</button>
                        <button onClick={irrigTurnOff} style={{
                          flex:1, padding:"12px 0", borderRadius:10, border:"none", cursor:"pointer",
                          fontWeight:700, fontSize:13, transition:"all .2s",
                          background: !irrigOn ? "linear-gradient(135deg,#ef4444,#dc2626)" : "#e2e8f0",
                          color: !irrigOn ? "#fff" : "#94a3b8",
                        }}>■ Tắt bơm</button>
                      </div>

                      {/* Chọn chế độ tưới */}
                      <div style={{ fontSize:10, fontWeight:700, color:"#64748b", marginBottom:6, letterSpacing:.4 }}>CHẾ ĐỘ TƯỚI</div>
                      <div style={{ display:"flex", gap:8 }}>
                        {[
                          { m:"nuoc", label:"💧 Tưới nước", color:"#0ea5e9",
                            desc:"Van nước + Van lượng 2 mở" },
                          { m:"phan", label:"🌿 Tưới phân", color:"#10b981",
                            desc:"Van phân + Van lượng 2 mở" },
                        ].map(r => (
                          <button key={r.m} onClick={() => applyIrrigMode(r.m)} style={{
                            flex:1, padding:"10px 6px", borderRadius:10, border:"none",
                            cursor:"pointer", textAlign:"center", transition:"all .2s",
                            background: irrigMode===r.m
                              ? `linear-gradient(135deg,${r.color},${r.color}cc)` : "#f8fafc",
                            color: irrigMode===r.m ? "#fff" : "#64748b",
                            outline: `2px solid ${irrigMode===r.m ? r.color : "transparent"}`,
                            boxShadow: irrigMode===r.m ? `0 2px 8px ${r.color}40` : "none",
                          }}>
                            <div style={{ fontWeight:800, fontSize:12, marginBottom:2 }}>{r.label}</div>
                            <div style={{ fontSize:9, opacity:.8 }}>{r.desc}</div>
                          </button>
                        ))}
                      </div>

                      {/* Trạng thái van */}
                      <div style={{ marginTop:12, display:"flex", gap:6, flexWrap:"wrap" }}>
                        {[
                          { label:"Van nước (Q0.2)", on: irrigOn && irrigMode==="nuoc", color:"#0ea5e9" },
                          { label:"Van phân (Q0.3)", on: irrigOn && irrigMode==="phan", color:"#10b981" },
                          { label:"Van lượng 2 (Q0.4)", on: irrigOn, color:"#8b5cf6" },
                        ].map(r => (
                          <div key={r.label} style={{ display:"flex", alignItems:"center", gap:5,
                            padding:"4px 10px", borderRadius:99,
                            background: r.on ? `${r.color}15` : "#f8fafc",
                            border: `1px solid ${r.on ? r.color+"40" : "#e2e8f0"}` }}>
                            <div style={{ width:7, height:7, borderRadius:"50%",
                              background: r.on ? r.color : "#e2e8f0",
                              boxShadow: r.on ? `0 0 5px ${r.color}` : "none" }}/>
                            <span style={{ fontSize:10, fontWeight:600, color: r.on ? r.color : "#94a3b8" }}>{r.label}</span>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Cột phải: slider tốc độ */}
                    <div style={{ borderRadius:14, padding:"14px 16px",
                      border:"1.5px solid #0ea5e930", background:"#0ea5e906" }}>
                      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:8 }}>
                        <div>
                          <div style={{ fontWeight:700, fontSize:13 }}>⚡ Tốc độ bơm tưới</div>
                          <div style={{ fontSize:10, color:"#94a3b8" }}>PWM đảo chiều — Q0.0</div>
                        </div>
                        <div style={{ fontSize:22, fontWeight:900, color:"#0ea5e9" }}>
                          {pumpIrrigSpeed}<span style={{ fontSize:11, color:"#94a3b8" }}>%</span>
                        </div>
                      </div>
                      <input type="range" min={0} max={100} value={pumpIrrigSpeed}
                        onChange={e => setPumpIrrigSpeedFn(+e.target.value)}
                        style={{ width:"100%", accentColor:"#0ea5e9", cursor:"pointer", height:20 }}/>
                      <div style={{ display:"flex", justifyContent:"space-between", fontSize:10, color:"#cbd5e1", marginTop:3 }}>
                        <span>0% (max tốc)</span>
                        <span style={{ color:"#0ea5e9" }}>▲ {pumpIrrigSpeed}%</span>
                        <span>100% (dừng)</span>
                      </div>
                      <div style={{ display:"flex", gap:5, marginTop:10 }}>
                        {[25, 50, 75, 100].map(p => (
                          <button key={p} onClick={() => setPumpIrrigSpeedFn(p)} style={{
                            flex:1, padding:"6px 0", borderRadius:7, border:"none", cursor:"pointer",
                            fontSize:11, fontWeight:600,
                            background: pumpIrrigSpeed===p ? "#0ea5e9" : "#e2e8f0",
                            color: pumpIrrigSpeed===p ? "#fff" : "#64748b",
                          }}>{p}%</button>
                        ))}
                      </div>
                      <div style={{ marginTop:12, padding:"7px 12px", borderRadius:8,
                        background:"#fef9c3", border:"1px solid #fde68a", fontSize:10, color:"#92400e" }}>
                        ⚠ 0% = motor max · 100% = motor dừng hoàn toàn
                      </div>
                      {/* Status pill */}
                      <div style={{ marginTop:10, display:"flex", alignItems:"center", gap:8,
                        padding:"7px 12px", borderRadius:9,
                        background: irrigOn ? "#eff6ff" : "#f8fafc",
                        border: `1px solid ${irrigOn ? "#bfdbfe" : "#e2e8f0"}` }}>
                        <div style={{ width:8, height:8, borderRadius:"50%",
                          background: irrigOn ? "#0ea5e9" : "#94a3b8",
                          boxShadow: irrigOn ? "0 0 8px #0ea5e9" : "none",
                          animation: irrigOn ? "pulse 1.4s ease-in-out infinite" : "none" }}/>
                        <span style={{ fontSize:12, fontWeight:600,
                          color: irrigOn ? "#1d4ed8" : "#64748b" }}>
                          {irrigOn
                            ? `Đang tưới ${irrigMode==="phan"?"phân":"nước"} — ${pumpIrrigSpeed}%`
                            : "Bơm tưới dừng"}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── Card 2: Bơm nước vào bồn (Q0.1 PWM) ── */}
                <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
                  <SectionTitle>🪣 Bơm nước vào bồn — Q0.1 PWM</SectionTitle>
                  <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap:14 }}>

                    {/* Cột trái: ON/OFF */}
                    <div>
                      <div style={{ fontSize:10, fontWeight:700, color:"#64748b", marginBottom:6, letterSpacing:.4 }}>BẬT / TẮT BƠM VÀO BỒN</div>
                      <div style={{ display:"flex", gap:8, marginBottom:14 }}>
                        <button onClick={() => {
                            ctrl.current.fillTank = true
                            setFillActive(true)
                            pubDevice()
                          }} style={{
                            flex:1, padding:"12px 0", borderRadius:10, border:"none", cursor:"pointer",
                            fontWeight:700, fontSize:13, transition:"all .2s",
                            background: fillActive ? "linear-gradient(135deg,#6366f1,#4f46e5)" : "#e2e8f0",
                            color: fillActive ? "#fff" : "#94a3b8",
                            boxShadow: fillActive ? "0 2px 8px rgba(99,102,241,.35)" : "none",
                          }}>● Bật bơm</button>
                        <button onClick={() => {
                            ctrl.current.fillTank = false
                            setFillActive(false)
                            pubDevice()
                          }} style={{
                            flex:1, padding:"12px 0", borderRadius:10, border:"none", cursor:"pointer",
                            fontWeight:700, fontSize:13, transition:"all .2s",
                            background: !fillActive ? "linear-gradient(135deg,#ef4444,#dc2626)" : "#e2e8f0",
                            color: !fillActive ? "#fff" : "#94a3b8",
                          }}>■ Tắt bơm</button>
                      </div>

                      {/* Trạng thái */}
                      <div style={{ display:"flex", alignItems:"center", gap:8,
                        padding:"10px 14px", borderRadius:12,
                        background: fillActive ? "#eef2ff" : "#f8fafc",
                        border: `1.5px solid ${fillActive ? "#c7d2fe" : "#e2e8f0"}` }}>
                        <div style={{ fontSize:28,
                          animation: fillActive ? "pulse 1s ease-in-out infinite" : "none" }}>
                          💦
                        </div>
                        <div>
                          <div style={{ fontWeight:800, fontSize:13,
                            color: fillActive ? "#3730a3" : "#94a3b8" }}>
                            {fillActive ? "Đang bơm nước vào bồn" : "Bơm dừng"}
                          </div>
                          <div style={{ fontSize:10, color:"#94a3b8", marginTop:2 }}>
                            Q0.1 PWM đảo chiều — chế độ thủ công
                          </div>
                          {fillActive && (
                            <div style={{ marginTop:5, display:"flex", alignItems:"center", gap:5 }}>
                              <div style={{ width:7, height:7, borderRadius:"50%", background:"#6366f1",
                                animation:"pulse 1s ease-in-out infinite" }}/>
                              <span style={{ fontSize:10, fontWeight:700, color:"#4f46e5" }}>Hoạt động</span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Cột phải: slider tốc độ */}
                    <div style={{ borderRadius:14, padding:"14px 16px",
                      border:"1.5px solid #6366f130", background:"#6366f106" }}>
                      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:8 }}>
                        <div>
                          <div style={{ fontWeight:700, fontSize:13 }}>⚡ Tốc độ bơm vào bồn</div>
                          <div style={{ fontSize:10, color:"#94a3b8" }}>PWM đảo chiều — Q0.1</div>
                        </div>
                        <div style={{ fontSize:22, fontWeight:900, color:"#6366f1" }}>
                          {pumpFillSpeed}<span style={{ fontSize:11, color:"#94a3b8" }}>%</span>
                        </div>
                      </div>
                      <input type="range" min={0} max={100} value={pumpFillSpeed}
                        onChange={e => setPumpFillSpeedFn(+e.target.value)}
                        style={{ width:"100%", accentColor:"#6366f1", cursor:"pointer", height:20 }}/>
                      <div style={{ display:"flex", justifyContent:"space-between", fontSize:10, color:"#cbd5e1", marginTop:3 }}>
                        <span>0% (max tốc)</span>
                        <span style={{ color:"#6366f1" }}>▲ {pumpFillSpeed}%</span>
                        <span>100% (dừng)</span>
                      </div>
                      <div style={{ display:"flex", gap:5, marginTop:10 }}>
                        {[25, 50, 75, 100].map(p => (
                          <button key={p} onClick={() => setPumpFillSpeedFn(p)} style={{
                            flex:1, padding:"6px 0", borderRadius:7, border:"none", cursor:"pointer",
                            fontSize:11, fontWeight:600,
                            background: pumpFillSpeed===p ? "#6366f1" : "#e2e8f0",
                            color: pumpFillSpeed===p ? "#fff" : "#64748b",
                          }}>{p}%</button>
                        ))}
                      </div>
                      <div style={{ marginTop:12, padding:"7px 12px", borderRadius:8,
                        background:"#fef9c3", border:"1px solid #fde68a", fontSize:10, color:"#92400e" }}>
                        ⚠ 0% = motor max · 100% = motor dừng hoàn toàn
                      </div>
                      {/* Status pill */}
                      <div style={{ marginTop:10, display:"flex", alignItems:"center", gap:8,
                        padding:"7px 12px", borderRadius:9,
                        background: fillActive ? "#eef2ff" : "#f8fafc",
                        border: `1px solid ${fillActive ? "#c7d2fe" : "#e2e8f0"}` }}>
                        <div style={{ width:8, height:8, borderRadius:"50%",
                          background: fillActive ? "#6366f1" : "#94a3b8",
                          boxShadow: fillActive ? "0 0 8px #6366f1" : "none",
                          animation: fillActive ? "pulse 1.4s ease-in-out infinite" : "none" }}/>
                        <span style={{ fontSize:12, fontWeight:600,
                          color: fillActive ? "#3730a3" : "#64748b" }}>
                          {fillActive
                            ? `Đang bơm vào bồn — ${pumpFillSpeed}%`
                            : "Bơm vào bồn dừng"}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── Card 3: Động cơ khuấy (Q0.5 Digital) ── */}

                <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
                  <SectionTitle>🌀 Động cơ khuấy — Q0.5 (Digital ON/OFF)</SectionTitle>
                  <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "auto 1fr", gap:20, alignItems:"center" }}>

                    {/* Nút ON / OFF */}
                    <div style={{ display:"flex", gap:10, minWidth: isMobile ? undefined : 260 }}>
                      <button onClick={() => {
                          ctrl.current.khuayOn = true; setKhuayOn(true); pubDevice()
                        }} style={{
                          flex:1, padding:"16px 0", borderRadius:12, border:"none", cursor:"pointer",
                          fontWeight:800, fontSize:15, transition:"all .2s",
                          background: khuayOn
                            ? "linear-gradient(135deg,#f59e0b,#d97706)"
                            : "#e2e8f0",
                          color: khuayOn ? "#fff" : "#94a3b8",
                          boxShadow: khuayOn ? "0 3px 12px rgba(245,158,11,.4)" : "none",
                        }}>
                        ● Bật khuấy
                      </button>
                      <button onClick={() => {
                          ctrl.current.khuayOn = false; setKhuayOn(false); pubDevice()
                        }} style={{
                          flex:1, padding:"16px 0", borderRadius:12, border:"none", cursor:"pointer",
                          fontWeight:800, fontSize:15, transition:"all .2s",
                          background: !khuayOn
                            ? "linear-gradient(135deg,#ef4444,#dc2626)"
                            : "#e2e8f0",
                          color: !khuayOn ? "#fff" : "#94a3b8",
                        }}>
                        ■ Tắt khuấy
                      </button>
                    </div>

                    {/* Trạng thái */}
                    <div style={{ borderRadius:14, padding:"16px 20px",
                      background: khuayOn ? "#fffbeb" : "#f8fafc",
                      border: `1.5px solid ${khuayOn ? "#fde68a" : "#e2e8f0"}`,
                      display:"flex", alignItems:"center", gap:14 }}>
                      <div style={{ fontSize:36,
                        animation: khuayOn ? "spin 1.2s linear infinite" : "none" }}>
                        ⚙
                      </div>
                      <div>
                        <div style={{ fontWeight:800, fontSize:14,
                          color: khuayOn ? "#92400e" : "#94a3b8" }}>
                          {khuayOn ? "Đang khuấy trộn dung dịch phân" : "Động cơ khuấy dừng"}
                        </div>
                        <div style={{ fontSize:11, color:"#94a3b8", marginTop:3 }}>
                          Q0.5 digital — không điều chỉnh tốc độ
                        </div>
                        {khuayOn && (
                          <div style={{ marginTop:6, display:"flex", alignItems:"center", gap:6 }}>
                            <div style={{ width:8, height:8, borderRadius:"50%", background:"#f59e0b",
                              animation:"pulse 1s ease-in-out infinite" }}/>
                            <span style={{ fontSize:11, fontWeight:700, color:"#d97706" }}>
                              Hoạt động
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── Card 4: Van điện từ — điều khiển thủ công ── */}
                <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
                  <SectionTitle>🔧 Van điện từ — điều khiển thủ công</SectionTitle>
                  <div style={{ fontSize:11, color:"#94a3b8", marginBottom:14 }}>
                    Bật/tắt từng van độc lập. Lưu ý: khi bơm tưới đang chạy, PLC tự quản lý van theo chế độ.
                  </div>
                  <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(3,1fr)", gap:10 }}>
                    {[
                      { id:1, key:"vanNuoc",   label:"Van nước",     icon:"🚰", color:"#0ea5e9",
                        desc:"Q0.2 — cấp nước tưới", on:vanNuoc },
                      { id:2, key:"vanPhan",   label:"Van phân",     icon:"🌿", color:"#10b981",
                        desc:"Q0.3 — cấp phân tưới", on:vanPhan },
                      { id:3, key:"vanLuong2", label:"Van lượng 2",  icon:"⚙",  color:"#8b5cf6",
                        desc:"Q0.4 — van đầu ra",    on:vanLuong2 },
                    ].map(v => (
                      <div key={v.id} style={{ borderRadius:14, padding:"14px 16px",
                        border: `1.5px solid ${v.on ? v.color+"50" : "#e2e8f0"}`,
                        background: v.on ? `${v.color}08` : "#f8fafc",
                        transition:"all .2s" }}>
                        {/* Header van */}
                        <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:12 }}>
                          <div style={{ width:38,height:38,borderRadius:10,fontSize:20,flexShrink:0,
                            background:`${v.color}20`,display:"flex",alignItems:"center",
                            justifyContent:"center" }}>{v.icon}</div>
                          <div>
                            <div style={{ fontWeight:700,fontSize:13,color:"#1e293b" }}>{v.label}</div>
                            <div style={{ fontSize:10,color:"#94a3b8" }}>{v.desc}</div>
                          </div>
                          {/* LED trạng thái */}
                          <div style={{ marginLeft:"auto", display:"flex", alignItems:"center", gap:5 }}>
                            <div style={{ width:10,height:10,borderRadius:"50%",
                              background: v.on ? v.color : "#e2e8f0",
                              boxShadow: v.on ? `0 0 8px ${v.color}` : "none",
                              transition:"all .3s" }}/>
                            <span style={{ fontSize:11,fontWeight:700,
                              color: v.on ? v.color : "#94a3b8" }}>
                              {v.on ? "Mở" : "Đóng"}
                            </span>
                          </div>
                        </div>
                        {/* Nút bật/tắt */}
                        <div style={{ display:"flex", gap:7 }}>
                          <button onClick={() => toggleValve(v.id, true)} style={{
                            flex:1, padding:"10px 0", borderRadius:9, border:"none", cursor:"pointer",
                            fontWeight:700, fontSize:12, transition:"all .2s",
                            background: v.on ? `linear-gradient(135deg,${v.color},${v.color}cc)` : "#e2e8f0",
                            color: v.on ? "#fff" : "#94a3b8",
                            boxShadow: v.on ? `0 2px 8px ${v.color}40` : "none",
                          }}>🔓 Mở van</button>
                          <button onClick={() => toggleValve(v.id, false)} style={{
                            flex:1, padding:"10px 0", borderRadius:9, border:"none", cursor:"pointer",
                            fontWeight:700, fontSize:12, transition:"all .2s",
                            background: !v.on ? "linear-gradient(135deg,#64748b,#475569)" : "#e2e8f0",
                            color: !v.on ? "#fff" : "#94a3b8",
                          }}>🔒 Đóng van</button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

              </div>
            )}


            {/* ── Lịch trình + ngưỡng: chỉ hiển thị trong chế độ AUTO ── */}
            {activeMode === "AUTO" && <div style={{ display:"flex", flexDirection:"column", gap:12 }}>
              <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
                <SectionTitle>⏰ Cài đặt lịch trình tự động</SectionTitle>
                <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(3,1fr)", gap:12 }}>
                  {SCHEDULE_ITEMS.map(r => (
                    <div key={r.label} style={{
                      borderRadius:14, border:`1.5px solid ${r.bd}`, background:r.bg,
                      padding:"14px 16px",
                    }}>
                      {/* Header */}
                      <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:12 }}>
                        <div style={{ width:40,height:40,borderRadius:12,background:r.color,flexShrink:0,
                          display:"flex",alignItems:"center",justifyContent:"center",fontSize:20 }}>
                          {r.icon}
                        </div>
                        <div style={{ flex:1, minWidth:0 }}>
                          <div style={{ fontWeight:700, fontSize:13, color:"#1e293b" }}>{r.label}</div>
                          <div style={{ fontSize:10, color:"#94a3b8" }}>{r.desc}</div>
                        </div>
                      </div>

                      {/* Giờ bắt đầu */}
                      {(() => {
                        const hVal = parseInt(sch(r.hKey), 10)
                        const mVal = parseInt(sch(r.mKey), 10)
                        const hErr = sch(r.hKey) !== "" && (isNaN(hVal) || hVal < 0 || hVal > 23)
                        const mErr = sch(r.mKey) !== "" && (isNaN(mVal) || mVal < 0 || mVal > 59)
                        return (
                          <div style={{ marginBottom:8 }}>
                            <div style={{ display:"flex", justifyContent:"space-between", marginBottom:4 }}>
                              <div style={{ fontSize:10, fontWeight:700, color:"#64748b", letterSpacing:.4 }}>GIỜ BẮT ĐẦU</div>
                              {(hErr || mErr) && (
                                <div style={{ fontSize:10, color:"#ef4444", fontWeight:600 }}>
                                  {hErr ? "Giờ: 0–23" : "Phút: 0–59"}
                                </div>
                              )}
                            </div>
                            <div style={{ display:"flex", alignItems:"center", gap:4, background:"#fff",
                              borderRadius:10, padding:"8px 10px",
                              border:`1px solid ${hErr || mErr ? "#ef4444" : "#e2e8f0"}`,
                              transition:"border-color .2s" }}>
                              <input type="number" min="0" max="23" value={sch(r.hKey)}
                                onChange={e => setSch(r.hKey, e.target.value)}
                                onBlur={e  => setSchClamped(r.hKey, e.target.value, 0, 23)}
                                style={{ flex:1, fontSize:22, fontWeight:900, border:"none", outline:"none",
                                  background:"transparent", textAlign:"center",
                                  color: hErr ? "#ef4444" : "#1e293b" }}/>
                              <span style={{ fontSize:18, fontWeight:900, color:"#cbd5e1" }}>:</span>
                              <input type="number" min="0" max="59" value={sch(r.mKey)}
                                onChange={e => setSch(r.mKey, e.target.value)}
                                onBlur={e  => setSchClamped(r.mKey, e.target.value, 0, 59)}
                                style={{ flex:1, fontSize:22, fontWeight:900, border:"none", outline:"none",
                                  background:"transparent", textAlign:"center",
                                  color: mErr ? "#ef4444" : "#1e293b" }}/>
                            </div>
                          </div>
                        )
                      })()}

                      {/* Thời lượng */}
                      {(() => {
                        const dVal = parseInt(sch(r.dKey), 10)
                        const dErr = sch(r.dKey) !== "" && (isNaN(dVal) || dVal < 0 || dVal > 999)
                        return (
                          <div>
                            <div style={{ display:"flex", justifyContent:"space-between", marginBottom:4 }}>
                              <div style={{ fontSize:10, fontWeight:700, color:"#64748b", letterSpacing:.4 }}>THỜI LƯỢNG (phút)</div>
                              {dErr && <div style={{ fontSize:10, color:"#ef4444", fontWeight:600 }}>0–999 phút</div>}
                            </div>
                            <div style={{ display:"flex", alignItems:"center", gap:6, background:"#fff",
                              borderRadius:10, padding:"8px 10px",
                              border:`1px solid ${dErr ? "#ef4444" : "#e2e8f0"}`,
                              transition:"border-color .2s" }}>
                              <input type="number" min="0" max="999" value={sch(r.dKey)}
                                onChange={e => setSch(r.dKey, e.target.value)}
                                onBlur={e  => setSchClamped(r.dKey, e.target.value, 0, 999)}
                                style={{ flex:1, fontSize:22, fontWeight:900, border:"none", outline:"none",
                                  background:"transparent", textAlign:"center",
                                  color: dErr ? "#ef4444" : r.color }}/>
                              <span style={{ fontSize:11, color:"#94a3b8", fontWeight:600 }}>ph</span>
                            </div>
                          </div>
                        )
                      })()}

                      {/* Summary */}
                      <div style={{ marginTop:10, padding:"6px 10px", borderRadius:9, textAlign:"center",
                        background:"#fff", border:`1.5px solid ${r.bd}`,
                        fontSize:13, fontWeight:800, color:r.color }}>
                        🕐 {String(sch(r.hKey)).padStart(2,"0")}:{String(sch(r.mKey)).padStart(2,"0")}
                        <span style={{ fontSize:11, fontWeight:500, color:"#94a3b8" }}>
                          &nbsp;·&nbsp;{sch(r.dKey)||0} phút
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
                <button onClick={pubSchedule} style={{ ...primaryBtn, marginTop:14 }}>
                  💾 Lưu lịch trình → PLC
                </button>
              </div>

              {/* Ngưỡng AUTO */}
              <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
                <SectionTitle>🎯 Ngưỡng điều khiển tự động</SectionTitle>

                {(() => {
                  /* ── Sub-components ── */
                  const GroupBadge = ({ color, label, sub }) => (
                    <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:10,
                      padding:"9px 14px", borderRadius:12,
                      background:`linear-gradient(90deg,${color}18,${color}06)`,
                      border:`1px solid ${color}30` }}>
                      <div style={{ width:3, height:32, borderRadius:99, background:color, flexShrink:0 }}/>
                      <div>
                        <div style={{ fontWeight:800, fontSize:14, color }}>{label}</div>
                        <div style={{ fontSize:10, color:"#94a3b8", marginTop:1 }}>{sub}</div>
                      </div>
                    </div>
                  )

                  /* Slider card dạng đầy đủ — dùng cho Humidity và Pressure */
                  const ThresholdCard = (r) => {
                    const target  = (v => isNaN(v) ? 0 : v)(parseFloat(setpoints[r.key]))
                    const cur     = sensors[r.sensorKey]
                    const status  = r.getStatus(cur, target)
                    const stColor = r.getColor(cur, target)
                    const curPct  = cur !== null ? Math.min(100,Math.max(0,(cur/r.max)*100)) : 0
                    const tgtPct  = Math.min(100,Math.max(0,(target/r.max)*100))
                    return (
                      <div style={{ marginBottom:10, borderRadius:14, padding:"13px 15px",
                        border:`1.5px solid ${r.color}22`, background:`${r.color}05` }}>
                        <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:8 }}>
                          <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                            <div style={{ width:34,height:34,borderRadius:10,
                              background:`${r.color}20`,display:"flex",alignItems:"center",
                              justifyContent:"center",fontSize:17 }}>{r.icon}</div>
                            <div>
                              <div style={{ fontWeight:700,fontSize:13,color:"#1e293b" }}>{r.label}</div>
                              <div style={{ fontSize:11,color:"#94a3b8" }}>
                                Hiện tại: <b style={{ color:stColor }}>
                                  {cur!==null?cur.toFixed(1):"—"} {r.unit}
                                </b>
                              </div>
                            </div>
                          </div>
                          <span style={{ fontSize:11,fontWeight:700,padding:"3px 9px",borderRadius:99,
                            background:`${stColor}18`,color:stColor,whiteSpace:"nowrap" }}>{status}</span>
                        </div>
                        <div style={{ position:"relative",height:8,background:"#e2e8f0",borderRadius:99,marginBottom:3,overflow:"visible" }}>
                          <div style={{ height:"100%",borderRadius:99,width:`${curPct}%`,
                            background:stColor,transition:"width .6s" }}/>
                          <div style={{ position:"absolute",top:-5,bottom:-5,left:`${tgtPct}%`,
                            transform:"translateX(-50%)",width:4,borderRadius:99,
                            background:r.color,boxShadow:`0 0 6px ${r.color}` }}/>
                        </div>
                        <div style={{ display:"flex",justifyContent:"space-between",fontSize:9,color:"#cbd5e1",marginBottom:10 }}>
                          <span>{r.min}</span>
                          <span style={{ color:r.color,fontWeight:700 }}>▲ {target} {r.unit}</span>
                          <span>{r.max}</span>
                        </div>
                        <div style={{ display:"flex",alignItems:"center",gap:8 }}>
                          <input type="range" min={r.min} max={r.max} step={r.step} value={target}
                            onChange={e=>setSetpoints(p=>({...p,[r.key]:e.target.value}))}
                            style={{ flex:1,accentColor:r.color,cursor:"pointer",height:18 }}/>
                          <div style={{ display:"flex",alignItems:"center",gap:3,background:"#fff",
                            borderRadius:9,padding:"5px 9px",border:`1.5px solid ${r.color}50`,flexShrink:0 }}>
                            <input type="number" value={setpoints[r.key]}
                              onChange={e=>setSetpoints(p=>({...p,[r.key]:e.target.value}))}
                              placeholder={String(r.defaultVal)}
                              style={{ width:38,fontSize:14,fontWeight:800,border:"none",outline:"none",
                                background:"transparent",textAlign:"center",color:r.color }}/>
                            <span style={{ fontSize:9,color:"#94a3b8",fontWeight:600 }}>{r.unit}</span>
                          </div>
                        </div>
                        <div style={{ marginTop:7,fontSize:10,color:"#64748b",
                          background:"#f8fafc",borderRadius:7,padding:"4px 9px",
                          borderLeft:`3px solid ${r.color}` }}>{r.note}</div>
                      </div>
                    )
                  }

                  /* Mini card NPK — hiển thị dạng grid 3 cột */
                  const NPKCard = (r) => {
                    const target  = (v => isNaN(v) ? 0 : v)(parseFloat(setpoints[r.key]))
                    const cur     = sensors[r.sensorKey]
                    const reached = cur !== null && cur >= target
                    const stColor = cur===null?"#94a3b8":reached?"#10b981":"#f59e0b"
                    const pct     = cur!==null?Math.min(100,(cur/r.max)*100):0
                    const tPct    = Math.min(100,(target/r.max)*100)
                    return (
                      <div style={{ borderRadius:14,padding:"12px 12px",
                        border:`1.5px solid ${r.color}30`,
                        background: reached?`${r.color}08`:"#fafafa" }}>
                        <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:6 }}>
                          <div style={{ display:"flex",alignItems:"center",gap:6 }}>
                            <div style={{ width:28,height:28,borderRadius:8,fontSize:14,
                              background:`${r.color}20`,display:"flex",alignItems:"center",
                              justifyContent:"center" }}>{r.icon}</div>
                            <div>
                              <div style={{ fontWeight:700,fontSize:12,color:"#1e293b" }}>{r.label}</div>
                              <div style={{ fontSize:10,color:"#94a3b8" }}>
                                {cur!==null?<b style={{ color:stColor }}>{cur.toFixed(0)} {r.unit}</b>:"—"}
                              </div>
                            </div>
                          </div>
                          {reached&&<span style={{ fontSize:14 }}>✅</span>}
                        </div>
                        <div style={{ position:"relative",height:6,background:"#e2e8f0",borderRadius:99,marginBottom:6,overflow:"visible" }}>
                          <div style={{ height:"100%",borderRadius:99,width:`${pct}%`,
                            background:stColor,transition:"width .6s" }}/>
                          <div style={{ position:"absolute",top:-3,bottom:-3,left:`${tPct}%`,
                            transform:"translateX(-50%)",width:3,borderRadius:99,
                            background:r.color,boxShadow:`0 0 4px ${r.color}` }}/>
                        </div>
                        <div style={{ display:"flex",alignItems:"center",gap:6 }}>
                          <input type="range" min={r.min} max={r.max} step={r.step} value={target}
                            onChange={e=>setSetpoints(p=>({...p,[r.key]:e.target.value}))}
                            style={{ flex:1,accentColor:r.color,cursor:"pointer",height:16 }}/>
                          <div style={{ display:"flex",alignItems:"center",gap:2,background:"#fff",
                            borderRadius:8,padding:"4px 7px",border:`1.5px solid ${r.color}50`,flexShrink:0 }}>
                            <input type="number" value={setpoints[r.key]}
                              onChange={e=>setSetpoints(p=>({...p,[r.key]:e.target.value}))}
                              placeholder={String(r.defaultVal)}
                              style={{ width:34,fontSize:13,fontWeight:800,border:"none",outline:"none",
                                background:"transparent",textAlign:"center",color:r.color }}/>
                            <span style={{ fontSize:9,color:"#94a3b8" }}>{r.unit}</span>
                          </div>
                        </div>
                      </div>
                    )
                  }

                  /* Compact monitor row — dùng cho TDS / pH (giám sát, không dừng bơm) */
                  const MonitorRow = (r) => {
                    const target  = (v => isNaN(v) ? 0 : v)(parseFloat(setpoints[r.key]))
                    const cur     = sensors[r.sensorKey]
                    const status  = r.getStatus(cur, target)
                    const stColor = r.getColor(cur, target)
                    return (
                      <div style={{ display:"flex",alignItems:"center",gap:10,
                        padding:"10px 12px",borderRadius:12,marginBottom:8,
                        border:`1px solid ${r.color}20`,background:`${r.color}04` }}>
                        <div style={{ width:30,height:30,borderRadius:9,fontSize:15,flexShrink:0,
                          background:`${r.color}20`,display:"flex",alignItems:"center",
                          justifyContent:"center" }}>{r.icon}</div>
                        <div style={{ flex:1,minWidth:0 }}>
                          <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:4 }}>
                            <span style={{ fontWeight:700,fontSize:12,color:"#1e293b" }}>{r.label}</span>
                            <span style={{ fontSize:10,fontWeight:700,padding:"2px 8px",borderRadius:99,
                              background:`${stColor}18`,color:stColor,whiteSpace:"nowrap" }}>{status}</span>
                          </div>
                          <div style={{ display:"flex",alignItems:"center",gap:8 }}>
                            <input type="range" min={r.min} max={r.max} step={r.step} value={target}
                              onChange={e=>setSetpoints(p=>({...p,[r.key]:e.target.value}))}
                              style={{ flex:1,accentColor:r.color,cursor:"pointer",height:16 }}/>
                            <div style={{ display:"flex",alignItems:"center",gap:2,background:"#fff",
                              borderRadius:8,padding:"3px 7px",border:`1.5px solid ${r.color}50`,flexShrink:0 }}>
                              <input type="number" value={setpoints[r.key]}
                                onChange={e=>setSetpoints(p=>({...p,[r.key]:e.target.value}))}
                                placeholder={String(r.defaultVal)}
                                style={{ width:34,fontSize:13,fontWeight:800,border:"none",outline:"none",
                                  background:"transparent",textAlign:"center",color:r.color }}/>
                              <span style={{ fontSize:9,color:"#94a3b8" }}>{r.unit}</span>
                            </div>
                          </div>
                          <div style={{ fontSize:9,color:"#94a3b8",marginTop:3 }}>
                            Hiện tại: <b style={{ color:stColor }}>
                              {cur!==null?cur.toFixed(cur>=10?1:2):"—"} {r.unit}
                            </b> &nbsp;|&nbsp; {r.note}
                          </div>
                        </div>
                      </div>
                    )
                  }

                  /* ── N, P, K check — bơm phân dừng khi đủ cả 3 ── */
                  const npkReached = (k) => {
                    const t = parseFloat(setpoints[k]) || 0
                    const v = sensors[{n:"nitrogen",p:"phosphorus",k:"potassium"}[k]]
                    return t > 0 && v !== null && v >= t
                  }
                  const allNPK = npkReached("n") && npkReached("p") && npkReached("k")

                  return (<>
                    {/* ══ Nhóm 1: BƠM TƯỚI ══ */}
                    <GroupBadge color="#0ea5e9" label="🚿 Bơm tưới" sub="Dừng bơm khi độ ẩm đất đạt ngưỡng" />
                    {ThresholdCard({
                      label:"Độ ẩm đất", key:"humidity", sensorKey:"humidity",
                      unit:"%", icon:"💧", color:"#0ea5e9",
                      min:0, max:100, step:1, defaultVal:60,
                      note:"Bơm dừng khi Độ ẩm ≥ Mục tiêu",
                      getStatus:(c,t)=>c===null?"—":c>=t?"✅ Đủ ẩm":c<t-20?"⚠ Khô hạn":"Đang tưới",
                      getColor: (c,t)=>c===null?"#94a3b8":c>=t?"#10b981":c<t-20?"#ef4444":"#f59e0b",
                    })}

                    {/* ══ Nhóm 2: BƠM PHÂN ══ */}
                    <div style={{ marginTop:4 }}>
                      <GroupBadge color="#10b981" label="🌱 Bơm phân" sub="Dừng bơm khi N, P, K đều đạt ngưỡng" />
                      {/* Trạng thái tổng NPK */}
                      <div style={{ display:"flex",alignItems:"center",gap:8,marginBottom:10,
                        padding:"8px 12px",borderRadius:10,
                        background: allNPK?"#dcfce7":"#fef9c3",
                        border:`1px solid ${allNPK?"#86efac":"#fde68a"}` }}>
                        <span style={{ fontSize:18 }}>{allNPK?"✅":"⏳"}</span>
                        <div>
                          <div style={{ fontSize:12,fontWeight:700,color:allNPK?"#166534":"#92400e" }}>
                            {allNPK?"Đủ dinh dưỡng — Có thể dừng bơm phân":"Chưa đủ — Bơm phân đang hoạt động"}
                          </div>
                          <div style={{ fontSize:10,color:"#64748b" }}>
                            Bơm dừng tự động khi cả N, P, K ≥ ngưỡng đặt
                          </div>
                        </div>
                      </div>
                      {/* NPK mini grid */}
                      <div style={{ display:"grid",
                        gridTemplateColumns: isMobile?"1fr":"repeat(3,1fr)",
                        gap:8, marginBottom:10 }}>
                        {[
                          { label:"Nitơ (N)",     key:"n", sensorKey:"nitrogen",   icon:"🟢", color:"#10b981", unit:"mg/kg", min:0, max:300, step:1, defaultVal:100 },
                          { label:"Phốt-pho (P)", key:"p", sensorKey:"phosphorus", icon:"🔴", color:"#ef4444", unit:"mg/kg", min:0, max:150, step:1, defaultVal:50  },
                          { label:"Kali (K)",      key:"k", sensorKey:"potassium",  icon:"🟡", color:"#f59e0b", unit:"mg/kg", min:0, max:400, step:1, defaultVal:150 },
                        ].map(r => <div key={r.key}>{NPKCard(r)}</div>)}
                      </div>
                    </div>

                    {/* ══ Nhóm 3: GIÁM SÁT & BẢO VỆ ══ */}
                    <div style={{ marginTop:4 }}>
                      <GroupBadge color="#8b5cf6" label="📊 Giám sát & Bảo vệ" sub="Cảnh báo — không trực tiếp dừng bơm" />
                      {[
                        { label:"Áp suất đường ống", key:"pressure", sensorKey:"pressure",
                          unit:"bar", icon:"💨", color:"#7c3aed",
                          min:0, max:5, step:0.1, defaultVal:2.0,
                          note:"Cảnh báo vỡ ống nếu áp < Ngưỡng đột ngột; quá áp nếu > Ngưỡng",
                          getStatus:(c,t)=>c===null?"—":c<t*0.4?"🚨 Vỡ ống?":c>t?"⚠ Quá áp":"✅ Bình thường",
                          getColor: (c,t)=>c===null?"#94a3b8":c<t*0.4?"#ef4444":c>t?"#f59e0b":"#10b981" },
                        { label:"TDS nước (trộn phân)", key:"tds", sensorKey:"tds_water",
                          unit:"ppm", icon:"💦", color:"#06b6d4",
                          min:0, max:2000, step:10, defaultVal:500,
                          note:"Giám sát nồng độ dung dịch phân khi đang trộn",
                          getStatus:(c,t)=>c===null?"—":c>=t?"✅ Đạt nồng độ":c<t*0.5?"Loãng":"Đang pha",
                          getColor: (c,t)=>c===null?"#94a3b8":c>=t?"#10b981":c<t*0.5?"#f59e0b":"#06b6d4" },
                        { label:"Độ pH nước",           key:"ph",  sensorKey:"ph",
                          unit:"pH", icon:"🧪", color:"#6366f1",
                          min:0, max:14, step:0.1, defaultVal:6.5,
                          note:"Theo dõi chất lượng nước; khoảng tối ưu 6.0–7.0",
                          getStatus:(c,t)=>c===null?"—":Math.abs(c-t)<=0.5?"✅ Tốt":c<t-0.5?"Chua":"Kiềm",
                          getColor: (c,t)=>c===null?"#94a3b8":Math.abs(c-t)<=0.5?"#10b981":c<t-0.5?"#f59e0b":"#8b5cf6" },
                      ].map(r => MonitorRow(r))}
                    </div>
                  </>)
                })()}

                <button onClick={pubThresholds} style={{ ...primaryBtn, marginTop:6 }}>
                  📡 Gửi ngưỡng → PLC
                </button>
              </div>
            </div>}
          </div>
        )}

        {/* ══ TAB: CẢM BIẾN ══ */}
        {tab === "sensors" && (
          <div style={{ display:"flex", flexDirection:"column", gap:12 }}>

            {/* Timestamp */}
            <div style={{ fontSize:12, color:"#94a3b8", textAlign:"right" }}>
              Cập nhật lúc: <b style={{ color:"#64748b" }}>{sensors.timestamp ?? "Chờ dữ liệu..."}</b>
            </div>

            {/* ── Nhóm 1: Môi trường ── */}
            <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
              <SectionTitle>🌍 Môi trường</SectionTitle>
              <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4,1fr)", gap:10 }}>
                {[
                  { icon:"💧", label:"Độ ẩm đất", key:"humidity", unit:"%", color:moistureColor(sensors.humidity),
                    max:100,
                    status: sensors.humidity===null?"—":sensors.humidity<40?"Khô hạn":sensors.humidity<65?"Trung bình":"Tốt",
                    stBg:   sensors.humidity===null?"#f1f5f9":sensors.humidity<40?"#fee2e2":sensors.humidity<65?"#fef9c3":"#dcfce7",
                    stTxt:  sensors.humidity===null?"#94a3b8":sensors.humidity<40?"#991b1b":sensors.humidity<65?"#854d0e":"#166534" },
                  { icon:"🌡", label:"Nhiệt độ", key:"temperature", unit:"°C", color:"#f59e0b",
                    max:50,
                    status: sensors.temperature===null?"—":sensors.temperature<15?"Lạnh":sensors.temperature>35?"Nóng":"Bình thường",
                    stBg:   sensors.temperature===null?"#f1f5f9":sensors.temperature<15?"#dbeafe":sensors.temperature>35?"#fee2e2":"#dcfce7",
                    stTxt:  sensors.temperature===null?"#94a3b8":sensors.temperature<15?"#1d4ed8":sensors.temperature>35?"#991b1b":"#166534" },
                  { icon:"💨", label:"Áp suất", key:"pressure", unit:"bar", color:"#0ea5e9",
                    max:5,
                    status: sensors.pressure===null?"—":sensors.pressure<1?"Thấp":sensors.pressure>3?"Cao":"Tốt",
                    stBg:   sensors.pressure===null?"#f1f5f9":sensors.pressure<1?"#fee2e2":sensors.pressure>3?"#fef9c3":"#dcfce7",
                    stTxt:  sensors.pressure===null?"#94a3b8":sensors.pressure<1?"#991b1b":sensors.pressure>3?"#854d0e":"#166534" },
                ].map(r => {
                  const val = sensors[r.key]
                  const pct = val !== null ? Math.min(100, Math.max(0, (val / r.max) * 100)) : 0
                  return (
                    <div key={r.key} style={{ borderRadius:13, padding:"14px", border:"1px solid #f1f5f9", background:"#f8fafc" }}>
                      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"start", marginBottom:6 }}>
                        <span style={{ fontSize:10, color:"#94a3b8", fontWeight:700, textTransform:"uppercase", letterSpacing:.4 }}>{r.label}</span>
                        <span style={{ fontSize:20 }}>{r.icon}</span>
                      </div>
                      <div style={{ fontSize:isMobile?26:32, fontWeight:900, color:r.color, lineHeight:1, marginBottom:8 }}>
                        {fmt(val)}<span style={{ fontSize:12, color:"#94a3b8", fontWeight:500, marginLeft:3 }}>{r.unit}</span>
                      </div>
                      <div style={{ height:6, borderRadius:99, background:"#e2e8f0", marginBottom:8, overflow:"hidden" }}>
                        <div style={{ height:"100%", width:`${pct}%`, background:r.color, borderRadius:99, transition:"width .7s" }}/>
                      </div>
                      <span style={{ fontSize:11, fontWeight:700, padding:"3px 10px", borderRadius:99,
                        background:r.stBg, color:r.stTxt }}>
                        {r.status}
                      </span>
                    </div>
                  )
                })}

                {/* Phao nước */}
                <div style={{ borderRadius:13, padding:"14px",
                  border:`1.5px solid ${sensors.float_switch ? "#a7f3d0" : "#fecaca"}`,
                  background: sensors.float_switch ? "#f0fdf4" : "#fef2f2" }}>
                  <div style={{ display:"flex", justifyContent:"space-between", alignItems:"start", marginBottom:6 }}>
                    <span style={{ fontSize:10, color:"#94a3b8", fontWeight:700, textTransform:"uppercase", letterSpacing:.4 }}>Phao nước</span>
                    <span style={{ fontSize:20 }}>🔵</span>
                  </div>
                  <div style={{ fontSize:isMobile?22:26, fontWeight:900,
                    color:sensors.float_switch?"#10b981":"#ef4444", lineHeight:1, marginBottom:8 }}>
                    {sensors.float_switch ? "Mức cao" : "Mức thấp"}
                  </div>
                  <div style={{ width:isMobile?48:60, height:isMobile?48:60, borderRadius:"50%", margin:"4px auto",
                    border:`3px solid ${sensors.float_switch?"#10b981":"#ef4444"}`,
                    display:"flex", alignItems:"center", justifyContent:"center",
                    background:sensors.float_switch?"#dcfce7":"#fee2e2",
                    fontSize:isMobile?22:26 }}>
                    {sensors.float_switch ? "🟢" : "🔴"}
                  </div>
                  <div style={{ textAlign:"center", marginTop:6, fontSize:11, fontWeight:700,
                    color:sensors.float_switch?"#166534":"#991b1b" }}>
                    {sensors.float_switch ? "Bồn đầy" : "Bồn cạn"}
                  </div>
                </div>
              </div>
            </div>

            {/* ── Nhóm 2: Thổ nhưỡng ── */}
            <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
              <SectionTitle>🧪 Thổ nhưỡng</SectionTitle>
              <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(3,1fr)", gap:10 }}>
                {[
                  { icon:"🧪", label:"Độ pH", key:"ph", unit:"pH", color:phColor(sensors.ph), max:14,
                    range:"5.5 – 7.5 pH",
                    status: sensors.ph===null?"—":sensors.ph<5.5?"Quá chua":sensors.ph>7.5?"Quá kiềm":"Trong ngưỡng",
                    stBg:   sensors.ph===null?"#f1f5f9":sensors.ph<5.5?"#fef9c3":sensors.ph>7.5?"#ede9fe":"#dcfce7",
                    stTxt:  sensors.ph===null?"#94a3b8":sensors.ph<5.5?"#854d0e":sensors.ph>7.5?"#6d28d9":"#166534" },
                  { icon:"⚡", label:"Độ dẫn điện (EC)", key:"conductivity", unit:"mS/cm", color:"#6366f1", max:5,
                    range:"0.5 – 2.0 mS/cm",
                    status: sensors.conductivity===null?"—":sensors.conductivity<0.5?"Thấp":sensors.conductivity>2?"Cao":"Tối ưu",
                    stBg:   sensors.conductivity===null?"#f1f5f9":sensors.conductivity<0.5?"#fee2e2":sensors.conductivity>2?"#fef9c3":"#dcfce7",
                    stTxt:  sensors.conductivity===null?"#94a3b8":sensors.conductivity<0.5?"#991b1b":sensors.conductivity>2?"#854d0e":"#166534" },
                  { icon:"🌊", label:"Độ mặn", key:"salinity", unit:"ppt", color:"#0ea5e9", max:5,
                    range:"0 – 1 ppt",
                    status: sensors.salinity===null?"—":sensors.salinity<0.5?"Thấp":sensors.salinity>2?"Mặn":"Bình thường",
                    stBg:   sensors.salinity===null?"#f1f5f9":sensors.salinity<0.5?"#f1f5f9":sensors.salinity>2?"#fef9c3":"#dcfce7",
                    stTxt:  sensors.salinity===null?"#94a3b8":sensors.salinity<0.5?"#94a3b8":sensors.salinity>2?"#854d0e":"#166534" },
                ].map(r => {
                  const val = sensors[r.key]
                  const pct = val !== null ? Math.min(100, Math.max(0, (val / r.max) * 100)) : 0
                  return (
                    <div key={r.key} style={{ borderRadius:13, padding:"14px", border:"1px solid #f1f5f9", background:"#f8fafc" }}>
                      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"start", marginBottom:4 }}>
                        <span style={{ fontSize:10, color:"#94a3b8", fontWeight:700, textTransform:"uppercase", letterSpacing:.4 }}>{r.label}</span>
                        <span style={{ fontSize:18 }}>{r.icon}</span>
                      </div>
                      <div style={{ fontSize:isMobile?24:30, fontWeight:900, color:r.color, lineHeight:1, marginBottom:4 }}>
                        {fmt(val)}<span style={{ fontSize:11, color:"#94a3b8", fontWeight:500, marginLeft:3 }}>{r.unit}</span>
                      </div>
                      <div style={{ fontSize:10, color:"#cbd5e1", marginBottom:8 }}>Tối ưu: {r.range}</div>
                      <div style={{ height:6, borderRadius:99, background:"#e2e8f0", marginBottom:8, overflow:"hidden" }}>
                        <div style={{ height:"100%", width:`${pct}%`, background:r.color, borderRadius:99, transition:"width .7s" }}/>
                      </div>
                      <span style={{ fontSize:11, fontWeight:700, padding:"3px 10px", borderRadius:99,
                        background:r.stBg, color:r.stTxt }}>
                        {r.status}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* ── Nhóm 3: Dinh dưỡng NPK + TDS ── */}
            <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
              <SectionTitle>🌱 Dinh dưỡng & TDS</SectionTitle>
              <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(5,1fr)", gap:10 }}>
                {[
                  { icon:"🟢", label:"Nitơ (N)",      key:"nitrogen",   unit:"mg/kg", color:"#10b981", desc:"Đa lượng" },
                  { icon:"🔴", label:"Phốt-pho (P)",  key:"phosphorus", unit:"mg/kg", color:"#ef4444", desc:"Đa lượng" },
                  { icon:"🟡", label:"Kali (K)",       key:"potassium",  unit:"mg/kg", color:"#f59e0b", desc:"Đa lượng" },
                  { icon:"🪨", label:"TDS đất",         key:"tds_soil",   unit:"ppm",   color:"#8b5cf6", desc:"Chất rắn hoà tan" },
                  { icon:"💦", label:"TDS nước",        key:"tds_water",  unit:"ppm",   color:"#06b6d4", desc:"Chất rắn hoà tan" },
                ].map(r => (
                  <div key={r.key} style={{ borderRadius:13, padding:"14px", border:"1px solid #f1f5f9", background:"#f8fafc" }}>
                    <div style={{ display:"flex", justifyContent:"space-between", alignItems:"start", marginBottom:4 }}>
                      <div>
                        <div style={{ fontSize:10, color:"#94a3b8", fontWeight:700, textTransform:"uppercase", letterSpacing:.4 }}>{r.label}</div>
                        <div style={{ fontSize:9, color:"#cbd5e1" }}>{r.desc}</div>
                      </div>
                      <span style={{ fontSize:18 }}>{r.icon}</span>
                    </div>
                    <div style={{ fontSize:isMobile?22:26, fontWeight:900, color:r.color, lineHeight:1, marginTop:8 }}>
                      {fmt(sensors[r.key])}
                      <span style={{ fontSize:10, color:"#94a3b8", fontWeight:500, marginLeft:3 }}>{r.unit}</span>
                    </div>
                    <div style={{ marginTop:8, height:4, borderRadius:99, background:`${r.color}25` }}>
                      <div style={{ height:"100%", width: sensors[r.key] ? "60%" : "0%",
                        background:r.color, borderRadius:99 }}/>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* ── Biểu đồ live — Môi trường ── */}
            <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
              <SectionTitle>📈 Biểu đồ môi trường (live)</SectionTitle>
              <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap:12 }}>
                <ChartCard title="Độ ẩm đất"   data={chartData} dataKey="humidity"     color="#10b981" unit="%"      loading={false}/>
                <ChartCard title="Nhiệt độ"     data={chartData} dataKey="temperature"  color="#f59e0b" unit="°C"     loading={false}/>
                <ChartCard title="Áp suất"      data={chartData} dataKey="pressure"     color="#0ea5e9" unit="bar"    loading={false}/>
                <ChartCard title="Độ pH"        data={chartData} dataKey="ph"           color="#6366f1" unit="pH"     loading={false}/>
              </div>
            </div>

            {/* ── Biểu đồ live — Thổ nhưỡng ── */}
            <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
              <SectionTitle>📈 Biểu đồ thổ nhưỡng (live)</SectionTitle>
              <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap:12 }}>
                <ChartCard title="Độ dẫn điện (EC)" data={chartData} dataKey="conductivity" color="#6366f1" unit="mS/cm" loading={false}/>
                <ChartCard title="Độ mặn"            data={chartData} dataKey="salinity"     color="#0ea5e9" unit="ppt"   loading={false}/>
                <ChartCard title="TDS đất"            data={chartData} dataKey="tds_soil"     color="#8b5cf6" unit="ppm"   loading={false}/>
                <ChartCard title="TDS nước"           data={chartData} dataKey="tds_water"    color="#06b6d4" unit="ppm"   loading={false}/>
              </div>
            </div>

            {/* ── Biểu đồ live — Dinh dưỡng NPK ── */}
            <div style={{ ...card, padding: isMobile ? 14 : 20 }}>
              <SectionTitle>📈 Biểu đồ dinh dưỡng NPK (live)</SectionTitle>
              <div style={{ display:"grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr 1fr", gap:12 }}>
                <ChartCard title="Nitơ (N)"      data={chartData} dataKey="nitrogen"   color="#10b981" unit="mg/kg" loading={false}/>
                <ChartCard title="Phốt-pho (P)"  data={chartData} dataKey="phosphorus" color="#ef4444" unit="mg/kg" loading={false}/>
                <ChartCard title="Kali (K)"       data={chartData} dataKey="potassium"  color="#f59e0b" unit="mg/kg" loading={false}/>
              </div>
            </div>
          </div>
        )}

        {/* ══ TAB: LỊCH SỬ ══ */}
        {tab === "history" && (
          <div style={{ display:"flex", flexDirection:"column", gap:14 }}>
            {/* ── Bộ chọn khoảng thời gian ── */}
            <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap" }}>
              <span style={{ fontSize:12, color:"#64748b", fontWeight:600 }}>Khoảng thời gian:</span>
              {[1, 2, 6, 24].map(h => (
                <button key={h} onClick={() => setHistoryHours(h)} style={{
                  padding:"5px 14px", borderRadius:20, border:"1px solid",
                  fontSize:12, fontWeight:600, cursor:"pointer", transition:"all .15s",
                  borderColor:   historyHours === h ? "#10b981" : "#e2e8f0",
                  background:    historyHours === h ? "#10b981" : "#f8fafc",
                  color:         historyHours === h ? "#fff"    : "#64748b",
                }}>
                  {h === 24 ? "24h" : `${h}h`}
                </button>
              ))}
              <button onClick={loadHistory} style={{ ...secondaryBtn, marginLeft:"auto" }}>🔄 Làm mới</button>
            </div>

          {/* ── Biểu đồ đa thông số — full width ── */}
          <div style={{ ...card, padding: isMobile ? 14 : 22 }}>
            <SectionTitle>Môi trường — {historyHours}h qua</SectionTitle>
            {loadingChart ? <Loading/>
              : historyData.length === 0 ? <Empty text="Chưa có dữ liệu — nhấn 🔄 để tải"/>
              : <ResponsiveContainer width="100%" height={isMobile ? 240 : 320}>
                  <LineChart data={historyData} margin={{ top:5,right:16,left:0,bottom:5 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9"/>
                    <XAxis dataKey="time" tick={{ fontSize:10 }} interval="preserveStartEnd"/>
                    <YAxis tick={{ fontSize:10 }}/>
                    <Tooltip contentStyle={{ borderRadius:10,border:"1px solid #f1f5f9",fontSize:12 }}/>
                    <Legend wrapperStyle={{ fontSize:12 }}/>
                    <Line type="monotone" dataKey="humidity"    stroke="#10b981" strokeWidth={2} dot={false} name="Độ ẩm (%)"/>
                    <Line type="monotone" dataKey="temperature" stroke="#f59e0b" strokeWidth={2} dot={false} name="Nhiệt độ (°C)"/>
                    <Line type="monotone" dataKey="pressure"    stroke="#0ea5e9" strokeWidth={2} dot={false} name="Áp suất (bar)"/>
                    <Line type="monotone" dataKey="ph"          stroke="#6366f1" strokeWidth={2} dot={false} name="pH"/>
                  </LineChart>
                </ResponsiveContainer>
            }
          </div>

          <div style={{ ...card, padding: isMobile ? 14 : 22 }}>
            <SectionTitle>Thổ nhưỡng & Dinh dưỡng — {historyHours}h qua</SectionTitle>
            {loadingChart ? <Loading/>
              : historyData.length === 0 ? <Empty text="Chưa có dữ liệu — nhấn 🔄 để tải"/>
              : <ResponsiveContainer width="100%" height={isMobile ? 240 : 320}>
                  <LineChart data={historyData} margin={{ top:5,right:16,left:0,bottom:5 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9"/>
                    <XAxis dataKey="time" tick={{ fontSize:10 }} interval="preserveStartEnd"/>
                    <YAxis tick={{ fontSize:10 }}/>
                    <Tooltip contentStyle={{ borderRadius:10,border:"1px solid #f1f5f9",fontSize:12 }}/>
                    <Legend wrapperStyle={{ fontSize:12 }}/>
                    <Line type="monotone" dataKey="conductivity" stroke="#6366f1" strokeWidth={2} dot={false} name="EC (mS/cm)"/>
                    <Line type="monotone" dataKey="salinity"     stroke="#0ea5e9" strokeWidth={2} dot={false} name="Độ mặn (ppt)"/>
                    <Line type="monotone" dataKey="tds_soil"     stroke="#8b5cf6" strokeWidth={2} dot={false} name="TDS đất (ppm)"/>
                    <Line type="monotone" dataKey="tds_water"    stroke="#06b6d4" strokeWidth={2} dot={false} name="TDS nước (ppm)"/>
                    <Line type="monotone" dataKey="nitrogen"     stroke="#10b981" strokeWidth={2} dot={false} name="N (mg/kg)"/>
                    <Line type="monotone" dataKey="phosphorus"   stroke="#ef4444" strokeWidth={2} dot={false} name="P (mg/kg)"/>
                    <Line type="monotone" dataKey="potassium"    stroke="#f59e0b" strokeWidth={2} dot={false} name="K (mg/kg)"/>
                  </LineChart>
                </ResponsiveContainer>
            }
          </div>

          {/* ── Bảng lịch sử van ── */}
          <div style={{ ...card, padding: isMobile ? 14 : 22 }}>
            <SectionTitle>Lịch sử điều khiển van</SectionTitle>
            {loadingChart ? <Loading/>
              : valveHistory.length === 0 ? <Empty text="Chưa có lịch sử van"/>
              : <div style={{ overflowX:"auto" }}>
                  <table style={{ width:"100%",borderCollapse:"collapse",fontSize:13 }}>
                    <thead>
                      <tr style={{ borderBottom:"2px solid #f1f5f9" }}>
                        {["Thời gian","Van","Trạng thái"].map(h=>(
                          <th key={h} style={{ textAlign:"left",padding:"8px 10px",color:"#94a3b8",fontWeight:600,fontSize:11,whiteSpace:"nowrap" }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {valveHistory.map((r,i)=>{
                        const vInfo = VALVES.find(v=>v.id===r.zone)
                        return (
                          <tr key={i} style={{ borderBottom:"1px solid #f8fafc" }}>
                            <td style={{ padding:"10px",color:"#64748b",fontSize:11,whiteSpace:"nowrap" }}>{r.time}</td>
                            <td style={{ padding:"10px",fontWeight:600,fontSize:13 }}>
                              {vInfo?.icon} {vInfo?.label ?? `Van ${r.zone}`}
                            </td>
                            <td style={{ padding:"10px" }}>
                              <span style={{ fontSize:11,fontWeight:700,padding:"3px 12px",borderRadius:99,
                                background:r.state==="ON"?"#dcfce7":"#fee2e2",
                                color:r.state==="ON"?"#166534":"#991b1b" }}>
                                {r.state==="ON"?"Mở":"Đóng"}
                              </span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
            }
          </div>
          </div>
        )}
      </main>

      {/* ══ BOTTOM NAV (mobile only) ══ */}
      {isMobile && (
        <nav style={{
          position:"fixed", bottom:0, left:0, right:0, height:62,
          background:"#fff", borderTop:"1px solid #e2e8f0",
          display:"flex", zIndex:100,
          boxShadow:"0 -2px 12px rgba(0,0,0,.08)",
        }}>
          {TABS.map(t => (
            <button key={t.id} onClick={() => setTab(t.id)} style={{
              flex:1, border:"none", background:"transparent", cursor:"pointer",
              display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center",
              gap:3, padding:"6px 0", position:"relative",
              color: tab === t.id ? "#10b981" : "#94a3b8",
            }}>
              {tab === t.id && (
                <div style={{ position:"absolute", top:0, left:"25%", right:"25%", height:2.5,
                  borderRadius:99, background:"#10b981" }}/>
              )}
              <span style={{ fontSize:20, lineHeight:1 }}>{t.icon}</span>
              <span style={{ fontSize:10, fontWeight:700, letterSpacing:.2 }}>{t.label}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  )
}

// ── PumpCard ──────────────────────────────────────────────────
function PumpCard({ title, desc, on, speed, color, onOn, onOff, onSpeed, isMobile }) {
  return (
    <div style={{ ...card, padding: isMobile ? 16 : 20 }}>
      <SectionTitle>{title}</SectionTitle>
      <div style={{ fontSize:12,color:"#64748b",marginBottom:12 }}>{desc}</div>
      <div style={{ display:"flex",gap:8,marginBottom:14 }}>
        <button onClick={onOn} style={{
          flex:1,padding:"12px 0",borderRadius:10,border:"none",cursor:"pointer",
          fontWeight:700,fontSize:13,transition:"all .2s",
          background:on?color:"#e2e8f0",color:on?"#fff":"#94a3b8",
        }}>● Bật bơm</button>
        <button onClick={onOff} style={{
          flex:1,padding:"12px 0",borderRadius:10,border:"none",cursor:"pointer",
          fontWeight:700,fontSize:13,transition:"all .2s",
          background:!on?"#ef4444":"#e2e8f0",color:!on?"#fff":"#94a3b8",
        }}>■ Dừng</button>
      </div>
      <div style={{ background:"#f8fafc",borderRadius:12,padding:12,border:"1px solid #f1f5f9" }}>
        <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8 }}>
          <span style={{ fontSize:11,fontWeight:700,color:"#64748b" }}>TỐC ĐỘ</span>
          <span style={{ fontSize:18,fontWeight:800,color:on?color:"#94a3b8" }}>{speed}%</span>
        </div>
        <input type="range" min="0" max="100" step="5" value={speed}
          onChange={e => onSpeed(+e.target.value)}
          style={{ width:"100%", accentColor:color, cursor:"pointer", height:20 }}/>
        <div style={{ display:"flex",gap:6,marginTop:10 }}>
          {[25,50,75,100].map(p=>(
            <button key={p} onClick={()=>onSpeed(p)} style={{
              flex:1,padding:"6px 0",borderRadius:7,border:"none",cursor:"pointer",
              fontSize:11,fontWeight:600,transition:"all .15s",
              background:speed===p?color:"#e2e8f0",color:speed===p?"#fff":"#64748b"
            }}>{p}%</button>
          ))}
        </div>
      </div>
      <div style={{ display:"flex",alignItems:"center",gap:8,marginTop:10,
        padding:"8px 12px",borderRadius:10,
        background:on?"#f0fdf4":"#f8fafc",
        border:`1px solid ${on?"#a7f3d0":"#e2e8f0"}` }}>
        <div style={{ width:8,height:8,borderRadius:"50%",background:on?color:"#94a3b8",
          boxShadow:on?`0 0 8px ${color}`:"none" }}/>
        <span style={{ fontSize:12,fontWeight:600,color:on?"#065f46":"#64748b" }}>
          {on?`Đang chạy — ${speed}%`:"Dừng"}
        </span>
      </div>
    </div>
  )
}

// ── Shared UI ─────────────────────────────────────────────────
function ChartCard({ title, data, dataKey, color, unit, onLoad, loading }) {
  return (
    <div style={{ ...card, padding:20 }}>
      <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12 }}>
        <SectionTitle>{title}</SectionTitle>
        {onLoad
          ? <button onClick={onLoad} style={secondaryBtn}>🔄</button>
          : <span style={{ fontSize:10, color:"#10b981", fontWeight:600,
              padding:"3px 8px", borderRadius:99, background:"#dcfce7" }}>● LIVE</span>
        }
      </div>
      {loading ? <Loading/>
        : data.length === 0 ? <Empty text="Đang chờ dữ liệu từ cảm biến..."/>
        : <ResponsiveContainer width="100%" height={200}>
            <LineChart data={data} margin={{ top:5,right:10,left:0,bottom:5 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9"/>
              <XAxis dataKey="time" tick={{ fontSize:10 }} interval="preserveStartEnd"/>
              <YAxis tick={{ fontSize:10 }} unit={unit}/>
              <Tooltip formatter={v=>[`${v} ${unit}`,title]} contentStyle={{ borderRadius:10,fontSize:12 }}/>
              <Line type="monotone" dataKey={dataKey} stroke={color} strokeWidth={2.5} dot={false}/>
            </LineChart>
          </ResponsiveContainer>
      }
    </div>
  )
}

function SectionTitle({ children }) {
  return (
    <div style={{ fontSize:13,fontWeight:700,color:"#334155",marginBottom:12,
      paddingBottom:10,borderBottom:"1px solid #f1f5f9" }}>
      {children}
    </div>
  )
}

function Loading() {
  return <div style={{ textAlign:"center",padding:"48px 0",color:"#94a3b8",fontSize:13 }}>⏳ Đang tải...</div>
}

function Empty({ text }) {
  return (
    <div style={{ textAlign:"center",padding:"48px 0",color:"#cbd5e1",fontSize:13 }}>
      <div style={{ fontSize:32,marginBottom:8 }}>📭</div>{text}
    </div>
  )
}
