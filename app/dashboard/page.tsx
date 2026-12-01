"use client";

import Link from "next/link";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { onAuthStateChanged, signOut } from "firebase/auth";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  updateDoc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import Papa from "papaparse";
import { auth, db } from "../../lib/firebase";
import { formatFirestoreDateNY } from "../../lib/date";
import { logDeletion } from "../../lib/deletionLog";
import LoadingScreen from "../../components/LoadingScreen";
import RepliesNavBadge from "../../components/RepliesNavBadge";
import TwilioBalanceCard from "../../components/TwilioBalanceCard";
import CallNumberCard from "../../components/CallNumberCard";
import BillingNavCard from "../../components/BillingNavCard";
import CallButton from "../../components/CallButton";
import LeadEditModal from "../../components/LeadEditModal";
import ColumnMapModal, { applyMapping, expandMultiline, type ColumnMap } from "../../components/ColumnMapModal";
import { DialPadButton } from "../../components/DialPad";
import { markInterested } from "../../lib/callDisposition";
import { modeOf, type WorkMode } from "../../lib/mode";
import ModeSwitch from "../../components/ModeSwitch";
import AutoDialer, { type DialProgress } from "../../components/AutoDialer";

type RowData = Record<string, string>;

type LeadItem = {
  id: string;
  uploadId?: string;
  name?: string;
  phone: string;
  phone2?: string;
  phone3?: string;
  phone4?: string;
  badPhones?: string[];
  interestedPhone?: string;
  numStatus?: Record<string, string>;
  rawPhone?: string;
  status?: string;
  validationNote?: string;
  sourceFileName?: string;
  rowIndex?: number;
  dialStatus?: string;
  badNumber?: boolean;
  voicemail?: boolean;
  archived?: boolean;
  interested?: boolean;
  company?: string;
  email?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  monthlyRevenue?: string;
  amountRequested?: string;
};

type UploadItem = {
  id: string;
  fileName: string;
  status: string;
  totalRows: number;
  validPhoneRows: number;
  createdAtLabel: string;
  sheetNo?: number;
};

type UploadItemWithSort = UploadItem & {
  createdAtMs: number;
};

type ToastType = "success" | "error" | "info";

type TemplateItem = {
  id: string;
  slot: number;
  name: string;
  smsMessage: string;
  followUpMessage: string;
};

// --- Instant-paint cache for uploads/templates -------------------------
// The dashboard used to have no cache at all: every visit re-ran a fully
// sequential chain of Firestore round trips (user doc -> uploads ->
// templates -> leads for the auto-selected file), showing all-zero stat
// cards and "Loading files..." the entire time. This mirrors the same
// localStorage instant-paint pattern already used on /replies — uploads
// and templates are cached independently (each written as soon as its own
// fetch resolves) so a repeat visit paints instantly while a fresh fetch
// quietly runs underneath.
const DASHBOARD_CACHE_KEY = "sms_dashboard_cache_v1";

// Messaging and Dialer keep separate caches so one never paints the other's files.
function cacheKeyFor(mode: WorkMode) {
  return mode === "dialer" ? `${DASHBOARD_CACHE_KEY}_dialer` : DASHBOARD_CACHE_KEY;
}

type DashboardCache = {
  uid: string;
  uploads: UploadItem[];
  templates: TemplateItem[];
  ts: number;
};

function readDashboardCache(mode: WorkMode): DashboardCache | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(cacheKeyFor(mode));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.uid !== "string" ||
      !Array.isArray(parsed.uploads) ||
      !Array.isArray(parsed.templates)
    ) {
      return null;
    }
    return parsed as DashboardCache;
  } catch {
    return null;
  }
}

function updateDashboardCache(
  uid: string,
  patch: Partial<Pick<DashboardCache, "uploads" | "templates">>,
  mode: WorkMode
) {
  if (typeof window === "undefined") return;
  try {
    const current = readDashboardCache(mode);
    const base: DashboardCache =
      current && current.uid === uid
        ? current
        : { uid, uploads: [], templates: [], ts: Date.now() };

    const next: DashboardCache = { ...base, ...patch, uid, ts: Date.now() };
    window.localStorage.setItem(cacheKeyFor(mode), JSON.stringify(next));
  } catch {
    // Private browsing / storage quota can throw here — safe to ignore,
    // the page just falls back to always fetching fresh.
  }
}

// Only trust the cache for the very first synchronous render if it
// demonstrably belongs to whoever is actually signed in right now (same
// safeguard used on /replies) — localStorage is shared by the whole
// browser, not scoped per account, so an already-logged-in user's
// synchronously-available auth.currentUser must match before we paint it.
function getInitialDashboardCache(mode: WorkMode): DashboardCache | null {
  const currentUid = auth.currentUser?.uid;
  if (!currentUid) return null;

  const cached = readDashboardCache(mode);
  if (cached && cached.uid === currentUid) return cached;

  return null;
}

// No pre-filled message - the box starts empty and shows a placeholder
// instead, so every campaign is written fresh or loaded from a template.
const DEFAULT_SMS_MESSAGE = "";

const DEFAULT_FOLLOW_UP_MESSAGE =
  "Hey, following up to know if you're still interested.";

const FOLLOW_UP_HOUR_OPTIONS = [4, 6, 8, 12, 24];

// Firebase App Hosting kills a request after ~5 minutes, and /api/send-sms
// processes each lead sequentially (a few Firestore reads/writes + one
// Twilio call per lead) - large sends need to be split into requests that
// each comfortably finish well inside that window. 150 leads per chunk
// keeps a single chunk in the tens-of-seconds range even under slow
// network/Twilio conditions, with real headroom to spare.
const SEND_CHUNK_SIZE = 150;

function getUSPhoneValidation(raw: string) {
  const original = String(raw || "").trim();

  if (!original) {
    return {
      valid: false,
      normalized: "",
      reason: "Format does not match US +1XXXXXXXXXX",
    };
  }

  const digits = original.replace(/\D/g, "");

  if (original.startsWith("+1")) {
    if (digits.length === 11 && digits.startsWith("1")) {
      return {
        valid: true,
        normalized: `+${digits}`,
        reason: "Valid US number",
      };
    }

    return {
      valid: false,
      normalized: "",
      reason: "Format does not match US +1XXXXXXXXXX",
    };
  }

  if (digits.length === 10) {
    return {
      valid: true,
      normalized: `+1${digits}`,
      reason: "Valid US number",
    };
  }

  if (digits.length === 11 && digits.startsWith("1")) {
    return {
      valid: true,
      normalized: `+1${digits.slice(1)}`,
      reason: "Valid US number",
    };
  }

  return {
    valid: false,
    normalized: "",
    reason: "Format does not match US +1XXXXXXXXXX",
  };
}

function guessPhoneColumn(headers: string[]) {
  const priorities = [
    "phone",
    "phone_number",
    "phonenumber",
    "mobile",
    "mobile_number",
    "contact",
    "contact_number",
    "number",
    "cell",
    "whatsapp",
  ];

  const normalized = headers.map((h) =>
    h.trim().toLowerCase().replace(/\s+/g, "_")
  );

  for (const target of priorities) {
    const foundIndex = normalized.findIndex(
      (h) => h === target || h.includes(target)
    );
    if (foundIndex !== -1) return headers[foundIndex];
  }

  return headers[0] || "";
}

// Files can carry several numbers per row ("Phone 1" ... "Phone 4"). Returns
// those columns in order (the guessed primary phone column is always first).
function findPhoneColumns(headers: string[], primary: string) {
  const numbered = headers
    .map((h) => ({
      h,
      m: h
        .trim()
        .toLowerCase()
        .match(/^(phone|mobile|cell|telephone|tel)[\s_#-]*(?:number|no\.?)?[\s_#-]*(\d+)$/),
    }))
    .filter((x) => x.m)
    .sort((a, b) => Number(a.m![2]) - Number(b.m![2]))
    .map((x) => x.h);
  const cols = numbered.length > 0 ? numbered : [primary];
  return cols.includes(primary) ? cols : [primary, ...cols];
}

// Every valid, distinct US number in the row's phone columns, in order.
function collectValidPhones(row: RowData, cols: string[]) {
  const out: string[] = [];
  for (const c of cols) {
    const v = getUSPhoneValidation(String(row[c] || ""));
    if (v.valid && !out.includes(v.normalized)) out.push(v.normalized);
  }
  return out;
}

// Some exports pack "Name  date-of-birth  address" (or "Business  start-date
// EIN") into one cell. Keep only the text before the first date.
function beforeDate(v: string) {
  const m = String(v || "").match(/^(.*?)\s+\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4}\b/);
  return (m ? m[1] : String(v || "")).trim();
}

function guessNameFromRow(row: RowData) {
  const raw = guessNameFromRowRaw(row);
  return beforeDate(String(raw || ""));
}

function guessNameFromRowRaw(row: RowData) {
  // Header-flexible: "Merchant name", "Marchant name", "Business Name",
  // "Owner", "Contact name" etc. Phone/number columns are never used.
  const preferred = [
    /^m[ae]r?chant/i,
    /^(full|customer|contact|owner|first)[\s_]*name/i,
    /^name$/i,
    /owner|principal|contact|decision/i,
    /name/i,
  ];
  const keys = Object.keys(row || {}).filter(
    (k) => !/phone|number|mobile|cell|email|file|business|company|dba|legal/i.test(k)
  );
  // "Owner First Name" + "Owner Last Name" style columns are joined.
  const firstKey = keys.find((k) => /first/i.test(k) && String(row[k] || "").trim() !== "");
  const lastKey = keys.find((k) => /last|surname/i.test(k) && String(row[k] || "").trim() !== "");
  if (firstKey && lastKey) {
    return `${String(row[firstKey]).trim()} ${String(row[lastKey]).trim()}`;
  }
  for (const rx of preferred) {
    const key = keys.find((k) => rx.test(k.trim()) && String(row[k] || "").trim() !== "");
    if (key) return String(row[key]).trim();
  }

  return (
    row["Name"] ||
    row["name"] ||
    row["Full Name"] ||
    row["full_name"] ||
    row["Customer Name"] ||
    row["customer_name"] ||
    row["First Name"] ||
    row["first_name"] ||
    ""
  );
}

// Pulls the optional business columns out of a row by header name, so files
// with different column spellings still import ("Company/Business Name",
// "Monthly Revenue", "Zip Code" ...). Missing columns are simply empty.
function extractLeadExtras(row: RowData) {
  const find = (rx: RegExp, exclude?: RegExp) => {
    const key = Object.keys(row || {}).find(
      (k) => rx.test(k.trim()) && !(exclude && exclude.test(k)) && String(row[k] || "").trim() !== ""
    );
    return key ? String(row[key]).trim() : "";
  };
  return {
    company: beforeDate(find(/company|business\s*name|dba/i, /phone|number|email/i)),
    email: find(/e-?mail/i),
    address: find(/address|street/i, /e-?mail|p\.?\s*o\.?\s*box/i),
    poBox: find(/p\.?\s*o\.?\s*box/i),
    city: find(/^city/i),
    state: find(/^state|^st$/i),
    zip: find(/zip|postal/i),
    monthlyRevenue: find(/monthly.*revenue|revenue/i),
    amountRequested: find(/amount.*request|requested/i),
  };
}

const compactBtn = (bg: string, color: string): CSSProperties => ({
  border: "none",
  background: bg,
  color,
  borderRadius: 10,
  padding: "7px 13px",
  fontSize: 13,
  fontWeight: 700,
  cursor: "pointer",
  whiteSpace: "nowrap",
});

const IMPORT_HEADERS = [
  "Merchant Name",
  "Company/Business Name",
  "Phone",
  "Email",
  "Address",
  "City",
  "State",
  "Zip",
  "Monthly Revenue",
  "Amount Requested",
];

function downloadSampleHeaders() {
  const blob = new Blob([IMPORT_HEADERS.join(",") + "\n"], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "lead-import-template.csv";
  a.click();
  URL.revokeObjectURL(url);
}

function truncateMiddle(value: string, start = 8, end = 6) {
  if (!value) return "-";
  if (value.length <= start + end + 3) return value;
  return `${value.slice(0, start)}...${value.slice(-end)}`;
}

function formatUSPhoneDisplay(raw: string) {
  const digits = String(raw || "").replace(/\D/g, "");
  const tenDigits =
    digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;

  if (tenDigits.length !== 10) return raw || "-";

  return `(${tenDigits.slice(0, 3)}) ${tenDigits.slice(3, 6)}-${tenDigits.slice(6)}`;
}

function statusChipTone(status?: string) {
  const value = String(status || "").toLowerCase();

  if (
    value.includes("completed") ||
    value.includes("sent") ||
    value.includes("success") ||
    value.includes("verified")
  ) {
    return {
      bg: "rgba(16, 185, 129, 0.12)",
      text: "#059669",
      border: "rgba(16, 185, 129, 0.25)",
    };
  }

  if (
    value.includes("failed") ||
    value.includes("error") ||
    value.includes("unverified")
  ) {
    return {
      bg: "rgba(239, 68, 68, 0.12)",
      text: "#dc2626",
      border: "rgba(239, 68, 68, 0.25)",
    };
  }

  if (value.includes("import")) {
    return {
      bg: "rgba(59, 130, 246, 0.12)",
      text: "#2563eb",
      border: "rgba(59, 130, 246, 0.25)",
    };
  }

  return {
    bg: "rgba(245, 158, 11, 0.12)",
    text: "#b45309",
    border: "rgba(245, 158, 11, 0.25)",
  };
}

function getCreatedAtMs(value: any) {
  try {
    if (!value) return 0;
    if (typeof value?.toDate === "function") {
      return value.toDate().getTime();
    }
    if (typeof value?.seconds === "number") {
      return value.seconds * 1000;
    }
    return 0;
  } catch {
    return 0;
  }
}

export default function DashboardPage() {
  const router = useRouter();
  // /dialer renders this same page in Dialer mode; /dashboard is Messaging.
  const pathname = usePathname();
  const workMode: WorkMode = pathname?.startsWith("/dialer") ? "dialer" : "sms";
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [checking, setChecking] = useState(true);
  const [userName, setUserName] = useState("User");
  const [profileUid, setProfileUid] = useState("");
  const [twilioNumber, setTwilioNumber] = useState("");

  const [uploading, setUploading] = useState(false);
  const [mapRequest, setMapRequest] = useState<{
    fileName: string;
    headers: string[];
    rows: RowData[];
    onConfirm: (map: ColumnMap) => void;
    onCancel: () => void;
  } | null>(null);
  const [editLeadId, setEditLeadId] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [updatingSheet, setUpdatingSheet] = useState(false);
  const [leadFilter, setLeadFilter] = useState<"all" | "interested" | "answered" | "bad" | "voicemail">("all");
  const [showImportHelp, setShowImportHelp] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [sendingSms, setSendingSms] = useState(false);
  const [sendingSingleSms, setSendingSingleSms] = useState(false);
  // Live progress for a chunked bulk send (see SEND_CHUNK_SIZE below) - null
  // when nothing is in flight, otherwise drives the "Batch X of Y" banner
  // so a large send doesn't look frozen for 20-30+ minutes.
  const [sendProgress, setSendProgress] = useState<{
    chunkIndex: number;
    totalChunks: number;
    sentSoFar: number;
    totalLeads: number;
  } | null>(null);

  const [uploads, setUploads] = useState<UploadItem[]>(
    () => getInitialDashboardCache(workMode)?.uploads || []
  );
  const [loadingUploads, setLoadingUploads] = useState(false);
  const [deletingUploadId, setDeletingUploadId] = useState("");

  const [dialProgress, setDialProgress] = useState<DialProgress>({
    currentId: "",
    outcomes: {},
    active: false,
  });
  const [selectedUploadId, setSelectedUploadId] = useState("");
  const [selectedUpload, setSelectedUpload] = useState<UploadItem | null>(null);
  const [selectedLeads, setSelectedLeads] = useState<LeadItem[]>([]);
  const [loadingSelectedLeads, setLoadingSelectedLeads] = useState(false);

  const [message, setMessage] = useState(DEFAULT_SMS_MESSAGE);
  const [campaignName, setCampaignName] = useState("");
  const [singlePhoneNumber, setSinglePhoneNumber] = useState("");

  const [followUpEnabled, setFollowUpEnabled] = useState(false);
  const [followUpMessage, setFollowUpMessage] = useState(
    DEFAULT_FOLLOW_UP_MESSAGE
  );
  const [followUpHours, setFollowUpHours] = useState<number>(4);

  const [templates, setTemplates] = useState<TemplateItem[]>(
    () => getInitialDashboardCache(workMode)?.templates || []
  );
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");

  const [searchTerm, setSearchTerm] = useState("");
  const [leadSearch, setLeadSearch] = useState("");
  const [leadPage, setLeadPage] = useState(1);

  const [toastOpen, setToastOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState("");
  const [toastType, setToastType] = useState<ToastType>("info");

  // Placeholder for the not-yet-built Email Marketing feature - clicking
  // the sidebar card just opens this "coming soon" popup instead of
  // navigating anywhere. No backend behind this yet.
  const [showEmailComingSoon, setShowEmailComingSoon] = useState(false);

  const isBusy = checking || uploading || sendingSms || sendingSingleSms;

  const showToast = (msg: string, type: ToastType = "info") => {
    setToastMessage(msg);
    setToastType(type);
    setToastOpen(true);

    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }

    toastTimerRef.current = window.setTimeout(() => {
      setToastOpen(false);
    }, 5000);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // A chunked bulk send runs as a series of requests driven by this browser
  // tab (see SEND_CHUNK_SIZE / handleSendSms) - closing or reloading the tab
  // mid-send stops it right where it is, with no way for the app to finish
  // the rest on its own. This native "are you sure" prompt is the one
  // real backstop against that happening by accident on a large send.
  useEffect(() => {
    if (!sendProgress || sendProgress.totalChunks <= 1) return;

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [sendProgress]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        router.push("/login");
        return;
      }

      try {
        // Kick off uploads/templates fetches immediately, in parallel with
        // the user-doc access check below, instead of sequentially after
        // it — they only need the uid (already available here), not the
        // result of the check. Access is still gated on the user-doc check
        // alone (isActive must be verified before showing anything), but
        // uploads/templates no longer sit behind two extra round trips of
        // waiting: they stream in as soon as they're ready, and paint
        // instantly from cache in the meantime.
        const userDocPromise = getDoc(doc(db, "users", user.uid));
        loadUploads(user.uid);
        loadTemplates(user.uid);

        const snap = await userDocPromise;

        if (!snap.exists() || snap.data().isActive !== true) {
          await signOut(auth).catch(() => {});
          router.push("/login");
          return;
        }

        const data = snap.data();

        // The superadmin account never sends messages - if it lands here
        // at all (a stale session, a bookmark, typing the URL directly),
        // send it to the cross-account overview instead of the SMS portal.
        // The login page also redirects this account straight to /admin on
        // sign-in, but that only fires during the actual login submit - it
        // can't catch an already-authenticated session landing here later.
        if (String(data.role || "").toLowerCase() === "superadmin") {
          router.push("/admin");
          return;
        }

        const safeName =
          String(data.name || "").trim() ||
          String(user.displayName || "").trim() ||
          String(user.email || "").split("@")[0] ||
          "User";

        setUserName(safeName);
        setProfileUid(user.uid);
        setTwilioNumber(
          String(data.twilioNumber || data.assignedTwilioNumber || "").trim()
        );

        // Restore whatever follow-up settings this user last sent with, so
        // the checkbox/message/hours don't silently reset to "off" on every
        // page reload. Without this, a client who turned follow-up on once
        // has no way of knowing it went back to off the next time they
        // visit - the send still succeeds normally, so nothing looks wrong.
        const savedSettings = data.lastFollowUpSettings || {};

        // Also restore which template (and message text) was last used, so
        // the "Load a saved template" dropdown and SMS Message box come
        // back exactly as they were left - not just the follow-up fields.
        // Templates load in parallel above (loadTemplates(user.uid)) and
        // may not have resolved yet, but that's fine: the dropdown's value
        // is just an id string, it renders correctly as soon as the
        // matching <option> arrives from that separate fetch.
        if (
          typeof savedSettings.selectedTemplateId === "string" &&
          savedSettings.selectedTemplateId
        ) {
          setSelectedTemplateId(savedSettings.selectedTemplateId);
        }
        if (
          typeof savedSettings.message === "string" &&
          savedSettings.message.trim()
        ) {
          setMessage(savedSettings.message);
        }

        if (typeof savedSettings.followUpEnabled === "boolean") {
          setFollowUpEnabled(savedSettings.followUpEnabled);
        }
        if (
          typeof savedSettings.followUpMessage === "string" &&
          savedSettings.followUpMessage.trim()
        ) {
          setFollowUpMessage(savedSettings.followUpMessage);
        }
        if (
          typeof savedSettings.followUpHours === "number" &&
          savedSettings.followUpHours > 0
        ) {
          setFollowUpHours(savedSettings.followUpHours);
        }

        setChecking(false);
      } catch (error) {
        console.error("Failed to validate user access", error);
        await signOut(auth).catch(() => {});
        router.push("/login");
      }
    });

    return () => unsub();
  }, [router]);

  useEffect(() => {
    if (!selectedUploadId) {
      setSelectedUpload(null);
      setSelectedLeads([]);
      return;
    }

    const upload = uploads.find((u) => u.id === selectedUploadId) || null;
    setSelectedUpload(upload);
    void loadLeadsForUpload(selectedUploadId);
  }, [selectedUploadId, uploads]);

  useEffect(() => {
    setLeadPage(1);
  }, [leadSearch, selectedUploadId]);

  const maxSheetRef = useRef(0);

  const loadUploads = async (uid?: string) => {
    try {
      setLoadingUploads(true);

      const currentUid = uid || profileUid || auth.currentUser?.uid;
      if (!currentUid) {
        setUploads([]);
        return;
      }

      const q = query(
        collection(db, "uploads"),
        where("ownerUid", "==", currentUid)
      );

      const snap = await getDocs(q);

      // Every sheet has its own permanent number (Sheet 1, 2, 3 ...), shared
      // across Messaging and Dialer. Older files get theirs now, oldest first.
      const sheetNos = new Map<string, number>();
      let maxNo = 0;
      snap.docs.forEach((d) => {
        const n = Number(d.data().sheetNo || 0);
        if (n > 0) {
          sheetNos.set(d.id, n);
          maxNo = Math.max(maxNo, n);
        }
      });
      snap.docs
        .filter((d) => !sheetNos.has(d.id))
        .sort((a, b) => getCreatedAtMs(a.data().createdAt) - getCreatedAtMs(b.data().createdAt))
        .forEach((d) => {
          maxNo += 1;
          sheetNos.set(d.id, maxNo);
          if (d.data().ownerUid === currentUid) {
            void updateDoc(d.ref, { sheetNo: maxNo }).catch((e) =>
              console.error("Could not save sheet number", e)
            );
          }
        });
      maxSheetRef.current = maxNo;

      const items: UploadItem[] = snap.docs
        .filter((d) => modeOf(d.data()) === workMode)
        .map((d) => {
          const data = d.data();
          const row: UploadItemWithSort = {
            id: d.id,
            fileName: data.fileName || "-",
            status: data.status || "imported",
            totalRows: Number(data.totalRows || 0),
            validPhoneRows: Number(data.validPhoneRows || 0),
            createdAtLabel: formatFirestoreDateNY(data.createdAt),
            sheetNo: sheetNos.get(d.id),
            createdAtMs: getCreatedAtMs(data.createdAt),
          };
          return row;
        })
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .map(({ createdAtMs, ...rest }) => rest);

      setUploads(items);
      updateDashboardCache(currentUid, { uploads: items }, workMode);

      if (!selectedUploadId && items.length > 0) {
        setSelectedUploadId(items[0].id);
      } else if (
        selectedUploadId &&
        !items.some((x) => x.id === selectedUploadId)
      ) {
        setSelectedUploadId(items[0]?.id || "");
      }
    } catch (error) {
      console.error("Failed to load uploads", error);
      showToast("Failed to load imported files.", "error");
    } finally {
      setLoadingUploads(false);
    }
  };

  // Switching Messaging <-> Dialer happens in place (see ModeSwitch): reset
  // what belongs to the old mode and load the new mode's files. The per-mode
  // cache paints them instantly while a fresh fetch runs underneath.
  const prevModeRef = useRef(workMode);
  useEffect(() => {
    if (prevModeRef.current === workMode) return;
    prevModeRef.current = workMode;
    setUploads(getInitialDashboardCache(workMode)?.uploads || []);
    setSelectedUploadId("");
    setSelectedUpload(null);
    setSelectedLeads([]);
    setLeadFilter("all");
    setLeadSearch("");
    setShowArchived(false);
    setEditLeadId("");
    const uid = auth.currentUser?.uid;
    if (uid) void loadUploads(uid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workMode]);

  const loadLeadsForUpload = async (uploadId: string) => {
    try {
      setLoadingSelectedLeads(true);

      const currentUid = profileUid || auth.currentUser?.uid;
      if (!currentUid) {
        setSelectedLeads([]);
        return;
      }

      const q = query(
        collection(db, "leads"),
        where("ownerUid", "==", currentUid),
        where("uploadId", "==", uploadId)
      );

      const snap = await getDocs(q);

      const items: LeadItem[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          uploadId: data.uploadId || "",
          name: data.name || "",
          phone: data.phone || "",
          rawPhone: data.rawPhone || "",
          status: data.status || "",
          validationNote: data.validationNote || "",
          sourceFileName: data.sourceFileName || "",
          rowIndex: typeof data.rowIndex === "number" ? data.rowIndex : undefined,
          dialStatus: data.dialStatus || "",
          badNumber: data.badNumber === true,
          phone2: data.phone2 || "",
          phone3: data.phone3 || "",
          phone4: data.phone4 || "",
          badPhones: Array.isArray(data.badPhones) ? data.badPhones.map(String) : [],
          interestedPhone: data.interestedPhone ? String(data.interestedPhone) : "",
          numStatus: data.numStatus && typeof data.numStatus === "object" ? (data.numStatus as Record<string, string>) : {},
          voicemail: data.voicemail === true,
          archived: data.archived === true,
          interested: data.interested === true,
          company: data.company || "",
          email: data.email || "",
          address: data.address || "",
          city: data.city || "",
          state: data.state || "",
          zip: data.zip || "",
          monthlyRevenue: data.monthlyRevenue || "",
          amountRequested: data.amountRequested || "",
        };
      });

      // Keep the file's original row order so dialing can resume where it
      // stopped (older uploads without rowIndex fall back to id order).
      items.sort((a, b) =>
        a.rowIndex !== undefined && b.rowIndex !== undefined
          ? a.rowIndex - b.rowIndex
          : a.id.localeCompare(b.id)
      );

      setSelectedLeads(items);
    } catch (error) {
      console.error("Failed to load leads for upload", error);
      setSelectedLeads([]);
      showToast("Failed to load leads for selected file.", "error");
    } finally {
      setLoadingSelectedLeads(false);
    }
  };

  const loadTemplates = async (uid?: string) => {
    try {
      setLoadingTemplates(true);

      const currentUid = uid || profileUid || auth.currentUser?.uid;
      if (!currentUid) {
        setTemplates([]);
        return;
      }

      const q = query(
        collection(db, "messageTemplates"),
        where("ownerUid", "==", currentUid)
      );

      const snap = await getDocs(q);

      const items: TemplateItem[] = snap.docs
        .map((d) => {
          const data = d.data();
          return {
            id: d.id,
            slot: Number(data.slot || 0),
            name: String(data.name || `Template ${data.slot || ""}`).trim(),
            smsMessage: String(data.smsMessage || ""),
            followUpMessage: String(data.followUpMessage || ""),
          };
        })
        .filter((t) => t.smsMessage.trim() !== "")
        .sort((a, b) => a.slot - b.slot);

      setTemplates(items);
      updateDashboardCache(currentUid, { templates: items }, workMode);
    } catch (error) {
      console.error("Failed to load templates", error);
    } finally {
      setLoadingTemplates(false);
    }
  };

  const handleLogout = async () => {
    await signOut(auth).catch(() => {});
    router.push("/login");
  };

  const handleContactSupport = () => {
    window.open("https://wa.me/971523480839", "_blank", "noopener,noreferrer");
  };

  const handleBlacklistedNumbers = () => {
    router.push("/blacklisted");
  };

  const handleCopyTwilioNumber = async () => {
    if (!twilioNumber) return;

    try {
      await navigator.clipboard.writeText(twilioNumber);
      showToast("Twilio number copied to clipboard.", "success");
    } catch (error) {
      console.error("Failed to copy Twilio number", error);
      showToast("Could not copy the number automatically.", "error");
    }
  };

  const handlePickFile = () => {
    fileInputRef.current?.click();
  };

  const handleTemplateSelect = (e: ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value;
    setSelectedTemplateId(value);

    if (!value) return;

    const template = templates.find((t) => t.id === value);
    if (!template) return;

    setMessage(template.smsMessage);

    const nextFollowUpEnabled = template.followUpMessage.trim()
      ? true
      : followUpEnabled;
    const nextFollowUpMessage = template.followUpMessage.trim()
      ? template.followUpMessage
      : followUpMessage;

    if (template.followUpMessage.trim()) {
      setFollowUpMessage(template.followUpMessage);
      setFollowUpEnabled(true);
    }

    showToast(`Loaded "${template.name}" into the message fields.`, "success");

    // Save this choice immediately, not just after the next send - without
    // this, merely picking a template to look at it (without sending) never
    // sticks, and reloading the page snaps back to whatever was last
    // actually sent instead of what was just selected.
    const uid = auth.currentUser?.uid;
    if (uid) {
      void persistFollowUpSettings(uid, {
        selectedTemplateId: value,
        message: template.smsMessage,
        followUpEnabled: nextFollowUpEnabled,
        followUpMessage: nextFollowUpMessage,
      });
    }
  };

  const handleCsvUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const user = auth.currentUser;
    const file = event.target.files?.[0];

    if (!user) {
      showToast("You are not signed in.", "error");
      return;
    }

    if (!file) return;

    setUploading(true);
    setUploadProgress(null);

    // Every format (CSV, Excel, PDF) ends up here first: the rep maps the
    // file's columns onto our fields, then the import runs on our headers.
    const processParsed = async (results: {
      data: RowData[];
      meta: { fields?: string[] };
    }) => {
      const expanded = expandMultiline(
        results.data || [],
        (results.meta.fields || []).filter((f) => String(f).trim() !== "")
      );
      const headers = expanded.headers;
      results = { data: expanded.rows, meta: { fields: headers } };
      if (!headers.length) {
        showToast("No column headers found in this file.", "error");
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }
      setUploading(false);
      setMapRequest({
        fileName: file.name,
        headers,
        rows: results.data || [],
        onConfirm: (map) => {
          setMapRequest(null);
          setUploading(true);
          const mapped = applyMapping(results.data || [], map);
          void processMapped({ data: mapped.data, meta: { fields: mapped.headers } });
        },
        onCancel: () => {
          setMapRequest(null);
          if (fileInputRef.current) fileInputRef.current.value = "";
        },
      });
    };

    const processMapped = async (results: {
      data: RowData[];
      meta: { fields?: string[] };
    }) => {
        try {
          const parsedRows = (results.data || []).filter((row) =>
            Object.values(row || {}).some(
              (value) => String(value || "").trim() !== ""
            )
          ) as RowData[];

          const detectedHeaders =
            results.meta.fields?.filter((field) => String(field).trim() !== "") ||
            [];

          if (!detectedHeaders.length) {
            showToast("No CSV headers found.", "error");
            setUploading(false);
            return;
          }

          const phoneColumn = guessPhoneColumn(detectedHeaders);
          const phoneCols = findPhoneColumns(detectedHeaders, phoneColumn);
          const validPhoneRows = parsedRows.filter(
            (row) => collectValidPhones(row, phoneCols).length > 0
          ).length;

          const uploadRef = await addDoc(collection(db, "uploads"), {
            fileName: file.name,
            uploadedBy: user.uid,
            ownerUid: user.uid,
            uploadedByName: userName,
            phoneColumn,
            totalRows: parsedRows.length,
            validPhoneRows,
            status: "imported",
            mode: workMode,
            sheetNo: maxSheetRef.current + 1,
            createdAt: serverTimestamp(),
          });
          maxSheetRef.current += 1;

          let imported = 0;
          let processed = 0;
          const totalToWrite = parsedRows.length;
          setUploadProgress({ done: 0, total: totalToWrite });

          // Written in batches of 400 (Firestore allows 500 per batch), which
          // is far faster than one write per lead, and drives the % shown.
          let batch = writeBatch(db);
          let inBatch = 0;

          for (const row of parsedRows) {
            const rawPhone = String(row[phoneColumn] || "");
            const validation = getUSPhoneValidation(rawPhone);
            // Phone 1..4: the first valid number is the lead's phone, the rest
            // are kept as phone2..phone4 for the dialer to try in order.
            const valids = collectValidPhones(row, phoneCols);
            const primaryPhone = valids[0] || "";
            const detectedName = String(guessNameFromRow(row) || "").trim();

            batch.set(doc(collection(db, "leads")), {
              uploadId: uploadRef.id,
              uploadedBy: user.uid,
              ownerUid: user.uid,
              name: detectedName,
              phone: primaryPhone || rawPhone,
              rawPhone,
              ...(valids[1] ? { phone2: valids[1] } : {}),
              ...(valids[2] ? { phone3: valids[2] } : {}),
              ...(valids[3] ? { phone4: valids[3] } : {}),
              status: primaryPhone ? "verified" : "unverified",
              validationNote: primaryPhone
                ? validation.valid && validation.normalized === primaryPhone
                  ? "Valid US number"
                  : "Valid US number (from another phone column)"
                : validation.reason,
              sourceFileName: file.name,
              mode: workMode,
              rowIndex: processed,
              ...extractLeadExtras(row),
              createdAt: serverTimestamp(),
            });

            if (primaryPhone) {
              imported += 1;
            }

            inBatch += 1;
            processed += 1;
            if (inBatch >= 400) {
              await batch.commit();
              batch = writeBatch(db);
              inBatch = 0;
              setUploadProgress({ done: processed, total: totalToWrite });
            }
          }

          if (inBatch > 0) {
            await batch.commit();
          }
          setUploadProgress({ done: totalToWrite, total: totalToWrite });

          await loadUploads(user.uid);
          setSelectedUploadId(uploadRef.id);
          showToast(
            `Import complete. ${imported} verified US leads saved from ${file.name}.`,
            "success"
          );
        } catch (error: any) {
          showToast(error?.message || "Import failed.", "error");
        } finally {
          setUploading(false);
          setUploadProgress(null);
          if (fileInputRef.current) {
            fileInputRef.current.value = "";
          }
        }
    };

    if (/\.pdf$/i.test(file.name)) {
      // Text-based PDF: rows are rebuilt from the text positions.
      try {
        const { readPdfRows } = await import("../../lib/pdfRows");
        const parsed = await readPdfRows(file);
        if (parsed.rows.length === 0) {
          throw new Error("No rows with phone numbers were found in this PDF.");
        }
        if (
          !window.confirm(
            `Found ${parsed.rows.length} rows in ${parsed.pages} page(s) of ${file.name}. Import them?`
          )
        ) {
          setUploading(false);
          if (fileInputRef.current) fileInputRef.current.value = "";
          return;
        }
        await processParsed({ data: parsed.rows, meta: { fields: parsed.headers } });
      } catch (error: any) {
        showToast(`PDF read failed: ${error?.message || "unsupported file"}`, "error");
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
      return;
    }

    if (/\.xlsx$/i.test(file.name)) {
      // Excel workbook: first sheet, first row = headers.
      try {
        const { readSheet } = await import("read-excel-file/browser");
        const sheet = await readSheet(file);
        const headerRow = (sheet[0] || []).map((h) => String(h ?? "").trim());
        const rows: RowData[] = sheet.slice(1).map((r) => {
          const obj: RowData = {};
          headerRow.forEach((h, i) => {
            if (h) obj[h] = String(r[i] ?? "").trim();
          });
          return obj;
        });
        await processParsed({ data: rows, meta: { fields: headerRow } });
      } catch (error: any) {
        showToast(`Excel read failed: ${error?.message || "unsupported file"}`, "error");
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
      return;
    }

    Papa.parse<RowData>(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        void processParsed({
          data: results.data as RowData[],
          meta: { fields: results.meta.fields },
        });
      },
      error: (error) => {
        showToast(`CSV read failed: ${error.message}`, "error");
        setUploading(false);
      },
    });
  };

  // Moves a file (and its leads) between Messaging and Dialer. Messages and
  // conversations are not touched.
  const [movingUploadId, setMovingUploadId] = useState("");
  const handleMoveUpload = async (uploadId: string) => {
    const target: WorkMode = workMode === "sms" ? "dialer" : "sms";
    const label = target === "dialer" ? "Dialer" : "Messaging";
    const ok = window.confirm(
      `Move this file and its leads to ${label}? It will leave this screen and appear under ${label}. Messages and replies are not changed.`
    );
    if (!ok) return;

    try {
      setMovingUploadId(uploadId);
      const uid = auth.currentUser?.uid;
      if (!uid) throw new Error("You are not signed in.");

      await updateDoc(doc(db, "uploads", uploadId), { mode: target });

      const leadsSnap = await getDocs(
        query(
          collection(db, "leads"),
          where("ownerUid", "==", uid),
          where("uploadId", "==", uploadId)
        )
      );
      for (let i = 0; i < leadsSnap.docs.length; i += 400) {
        const batch = writeBatch(db);
        leadsSnap.docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, { mode: target }));
        await batch.commit();
      }

      if (selectedUploadId === uploadId) {
        setSelectedUploadId("");
        setSelectedUpload(null);
        setSelectedLeads([]);
      }
      await loadUploads(uid);
      showToast(`File moved to ${label}.`, "success");
    } catch (error: any) {
      showToast(error?.message || "Could not move the file.", "error");
    } finally {
      setMovingUploadId("");
    }
  };

  // "Update sheet": hides every lead that has already been dialed (called,
  // voicemail, wrong number) so the list only holds numbers still to call and
  // auto-dial carries on from the next one. Leads are hidden, not deleted -
  // interested customers stay in Dialer Replies, and "Show removed" lists them.
  const handleUpdateSheet = async () => {
    const done = selectedLeads.filter(
      (l) => !l.archived && (l.dialStatus || l.voicemail || l.badNumber)
    );
    if (done.length === 0) {
      showToast("Nothing to remove yet.", "info");
      return;
    }
    const vm = done.filter((l) => l.voicemail).length;
    const ok = window.confirm(
      `Update sheet: remove ${done.length} already-dialed lead(s)${
        vm > 0 ? ` (${vm} voicemail)` : ""
      } from this list? They are hidden, not deleted, and interested customers stay in Dialer Replies. Dialing continues with the numbers not called yet.`
    );
    if (!ok) return;

    try {
      setUpdatingSheet(true);
      for (let i = 0; i < done.length; i += 400) {
        const batch = writeBatch(db);
        done.slice(i, i + 400).forEach((l) =>
          batch.update(doc(db, "leads", l.id), {
            archived: true,
            archivedAt: serverTimestamp(),
          })
        );
        await batch.commit();
      }
      const ids = new Set(done.map((l) => l.id));
      setSelectedLeads((prev) => prev.map((l) => (ids.has(l.id) ? { ...l, archived: true } : l)));
      showToast(`${done.length} lead(s) removed from the sheet.`, "success");
    } catch (error: any) {
      showToast(error?.message || "Could not update the sheet.", "error");
    } finally {
      setUpdatingSheet(false);
    }
  };

  const handleDeleteUpload = async (uploadId: string) => {
    const ok = window.confirm(
      "Delete this file record only? Leads under it will remain unless deleted separately."
    );
    if (!ok) return;

    try {
      setDeletingUploadId(uploadId);
      const deletedUpload = uploads.find((upload) => upload.id === uploadId);
      await deleteDoc(doc(db, "uploads", uploadId));
      void logDeletion({
        type: "upload_record",
        fileName: deletedUpload?.fileName,
        source: "dashboard_uploads",
      });
      setUploads((prev) => prev.filter((upload) => upload.id !== uploadId));

      if (selectedUploadId === uploadId) {
        setSelectedUploadId("");
        setSelectedUpload(null);
        setSelectedLeads([]);
      }

      showToast("File record deleted.", "success");
    } catch (error: any) {
      showToast(error?.message || "Failed to delete file.", "error");
    } finally {
      setDeletingUploadId("");
    }
  };

  // Remembers whatever follow-up settings were just used (on or off) so the
  // next visit restores them instead of silently defaulting back to off.
  // Best-effort: a failure here should never block the send flow the user
  // is actually waiting on.
  const persistFollowUpSettings = async (
    uid: string,
    overrides?: Partial<{
      selectedTemplateId: string;
      message: string;
      followUpEnabled: boolean;
      followUpMessage: string;
      followUpHours: number;
    }>
  ) => {
    // Accepts overrides because React state setters are async - a caller
    // that just called setMessage(...)/setFollowUpEnabled(...) a line above
    // would otherwise read the OLD values here (this closure's `message`/
    // `followUpEnabled` etc. haven't re-rendered yet). Passing the
    // just-computed values directly avoids saving stale data.
    try {
      await setDoc(
        doc(db, "users", uid),
        {
          lastFollowUpSettings: {
            selectedTemplateId,
            message,
            followUpEnabled,
            followUpMessage,
            followUpHours,
            ...overrides,
          },
        },
        { merge: true }
      );
    } catch (error) {
      console.error("Failed to save last follow-up settings (non-fatal)", error);
    }
  };

  const scheduleFollowUp = async (params: {
    idToken: string;
    campaignName: string;
    fileId: string;
    fileName: string;
    recipients: { name: string; phone: string }[];
    // When true, suppresses this function's own toast - used when calling
    // it once per SMS chunk (see handleSendSms) so a large send doesn't
    // spam a toast every ~150 recipients. The caller shows one aggregate
    // toast at the end instead.
    silent?: boolean;
  }) => {
    if (!followUpEnabled) {
      return { ok: true, scheduled: 0, attempted: 0 };
    }

    if (!followUpMessage.trim()) {
      if (!params.silent) {
        showToast(
          "Follow-up is enabled but the follow-up message is empty, so it was not scheduled.",
          "error"
        );
      }
      return { ok: false, scheduled: 0, attempted: params.recipients.length };
    }

    try {
      const res = await fetch("/api/schedule-follow-up", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.idToken}`,
        },
        body: JSON.stringify({
          campaignName: params.campaignName,
          fileId: params.fileId,
          fileName: params.fileName,
          message: followUpMessage.trim(),
          delayHours: followUpHours,
          recipients: params.recipients,
        }),
      });

      const data = await res.json();

      if (!res.ok || !data.ok) {
        if (!params.silent) {
          showToast(
            data.error || "Failed to schedule the follow-up message.",
            "error"
          );
        }
        return {
          ok: false,
          scheduled: 0,
          attempted: params.recipients.length,
          error: data.error,
        };
      }

      if (!params.silent) {
        showToast(
          `Follow-up scheduled for ${followUpHours}h from now (${params.recipients.length} recipient${
            params.recipients.length === 1 ? "" : "s"
          }).`,
          "success"
        );
      }

      return {
        ok: true,
        scheduled: typeof data.scheduled === "number" ? data.scheduled : params.recipients.length,
        attempted: params.recipients.length,
      };
    } catch (error: any) {
      console.error(error);
      if (!params.silent) {
        showToast(
          error?.message || "Unexpected error while scheduling follow-up.",
          "error"
        );
      }
      return {
        ok: false,
        scheduled: 0,
        attempted: params.recipients.length,
        error: error?.message,
      };
    }
  };

  const handleSendSms = async () => {
    const user = auth.currentUser;

    if (!user) {
      showToast("You are not signed in.", "error");
      return;
    }

    if (!selectedUploadId || !selectedUpload) {
      showToast("Please select a file first.", "error");
      return;
    }

    if (!message.trim()) {
      showToast("Please write an SMS message.", "error");
      return;
    }

    const verifiedLeads = selectedLeads.filter(
      (lead) => String(lead.status || "").toLowerCase() === "verified"
    );

    if (!verifiedLeads.length) {
      showToast("No verified US leads found in selected file.", "error");
      return;
    }

    setSendingSms(true);

    // Splitting into fixed-size chunks sent as SEPARATE requests, one at a
    // time - see SEND_CHUNK_SIZE above for why. Each chunk still writes
    // messages/conversations exactly as before; only the request boundary
    // changes, so a chunk failure only ever loses that chunk, never the
    // ones already completed.
    const chunks: typeof verifiedLeads[] = [];
    for (let i = 0; i < verifiedLeads.length; i += SEND_CHUNK_SIZE) {
      chunks.push(verifiedLeads.slice(i, i + SEND_CHUNK_SIZE));
    }

    setSendProgress({
      chunkIndex: 0,
      totalChunks: chunks.length,
      sentSoFar: 0,
      totalLeads: verifiedLeads.length,
    });

    try {
      const idToken = await user.getIdToken();
      const resolvedCampaignName =
        campaignName.trim() || `Campaign for ${selectedUpload.fileName}`;

      let totalSuccess = 0;
      let totalFailed = 0;
      let totalAttempted = 0;
      let anyChunkErrored = false;

      // Follow-up scheduling happens PER CHUNK now, right after that
      // chunk's SMS send, instead of once at the very end with the whole
      // list. This fixes a real bug: scheduling once at the end reused the
      // idToken captured before the loop started, and a large send (e.g.
      // 5,000 leads across ~34 chunks) can easily run long enough for that
      // token to expire - when it does, the ONE follow-up request for
      // every single recipient fails at once, so NOBODY gets a follow-up
      // even though every message sent fine. Scheduling per chunk with a
      // freshly-fetched token means a failure only ever costs that one
      // chunk's ~150 recipients, not the entire blast.
      let followUpScheduledTotal = 0;
      let followUpAttemptedTotal = 0;
      let anyFollowUpChunkErrored = false;

      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
        const chunk = chunks[chunkIndex];

        setSendProgress({
          chunkIndex: chunkIndex + 1,
          totalChunks: chunks.length,
          sentSoFar: totalAttempted,
          totalLeads: verifiedLeads.length,
        });

        // Fresh token per chunk - a large send can run long enough for the
        // original getIdToken() result to be close to expiring. Reused for
        // both this chunk's SMS send and its follow-up scheduling call
        // right below.
        const chunkToken = chunks.length > 1 ? await user.getIdToken() : idToken;
        const chunkRecipients = chunk.map((lead) => ({
          name: lead.name || "",
          phone: lead.phone || "",
        }));

        let chunkSendOk = false;

        try {
          const res = await fetch("/api/send-sms", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${chunkToken}`,
            },
            body: JSON.stringify({
              campaignName: resolvedCampaignName,
              fileId: selectedUploadId,
              fileName: selectedUpload.fileName,
              message: message.trim(),
              leads: chunkRecipients,
            }),
          });

          const data = await res.json();

          if (!res.ok || !data.ok) {
            anyChunkErrored = true;
            totalFailed += chunk.length;
            totalAttempted += chunk.length;
            console.error("Chunk failed", data.error);
          } else {
            totalSuccess += data.success || 0;
            totalFailed += data.failed || 0;
            totalAttempted += data.total || chunk.length;
            chunkSendOk = true;
          }
        } catch (chunkError) {
          // One chunk failing outright (network blip, etc.) must not stop
          // the rest of a large blast - keep going so the remaining chunks
          // still get their chance, then report the shortfall at the end.
          anyChunkErrored = true;
          totalFailed += chunk.length;
          totalAttempted += chunk.length;
          console.error("Chunk request failed", chunkError);
        }

        if (chunkSendOk) {
          const followUpResult = await scheduleFollowUp({
            idToken: chunkToken,
            campaignName: resolvedCampaignName,
            fileId: selectedUploadId,
            fileName: selectedUpload.fileName,
            recipients: chunkRecipients,
            silent: true,
          });

          followUpScheduledTotal += followUpResult.scheduled;
          followUpAttemptedTotal += followUpResult.attempted;
          if (!followUpResult.ok) {
            anyFollowUpChunkErrored = true;
            console.error("Follow-up scheduling failed for chunk", followUpResult.error);
          }
        }
      }

      setSendProgress({
        chunkIndex: chunks.length,
        totalChunks: chunks.length,
        sentSoFar: totalAttempted,
        totalLeads: verifiedLeads.length,
      });

      await addDoc(collection(db, "campaigns"), {
        ownerUid: user.uid,
        createdBy: user.uid,
        uploadId: selectedUploadId,
        fileName: selectedUpload.fileName,
        name: resolvedCampaignName,
        message: message.trim(),
        totalRecipients: verifiedLeads.length,
        successCount: totalSuccess,
        failedCount: totalFailed,
        status:
          totalFailed > 0
            ? anyChunkErrored
              ? "completed_with_errors"
              : "completed_with_failures"
            : "completed",
        createdByName: userName,
        createdAt: serverTimestamp(),
        followUpEnabled,
        followUpHours: followUpEnabled ? followUpHours : null,
      });

      // Combined into ONE toast call - showToast only has a single slot
      // (toastMessage/toastOpen are single values, not a queue), so firing
      // it twice back-to-back would just silently overwrite the first
      // message before React ever painted it. That was a real bug: the
      // "SMS finished" summary was never actually visible, only whichever
      // follow-up toast came right after it.
      let summary = `SMS finished. Sent: ${totalSuccess}, Failed: ${totalFailed}, Total Verified Sent Attempted: ${totalAttempted}.`;
      if (anyChunkErrored) {
        summary += " Some batches hit a network/server error - check the count above against your list.";
      }

      if (followUpEnabled) {
        summary += ` Follow-ups: ${followUpScheduledTotal} of ${followUpAttemptedTotal} scheduled for ${followUpHours}h from now.`;
        if (anyFollowUpChunkErrored) {
          summary += " Some batches failed to schedule - check the Follow-Ups tab against your list.";
        }
      }

      showToast(
        summary,
        anyChunkErrored || anyFollowUpChunkErrored
          ? "error"
          : totalFailed > 0
          ? "info"
          : "success"
      );

      setCampaignName("");
      setMessage(DEFAULT_SMS_MESSAGE);
      setSelectedTemplateId("");
    } catch (error: any) {
      console.error(error);
      showToast(error?.message || "Unexpected error while sending SMS.", "error");
    } finally {
      setSendingSms(false);
      setSendProgress(null);
    }
  };

  const handleSendSingleSms = async () => {
    const user = auth.currentUser;

    if (!user) {
      showToast("You are not signed in.", "error");
      return;
    }

    if (!message.trim()) {
      showToast("Please write an SMS message first.", "error");
      return;
    }

    const validation = getUSPhoneValidation(singlePhoneNumber);

    if (!validation.valid) {
      showToast("Please enter one valid US phone number.", "error");
      return;
    }

    setSendingSingleSms(true);

    try {
      const idToken = await user.getIdToken();
      const directCampaignName = `Direct Send ${new Date().toLocaleString()}`;

      const res = await fetch("/api/send-sms", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          campaignName: directCampaignName,
          fileId: "",
          fileName: "Single USA Number",
          message: message.trim(),
          leads: [
            {
              name: "",
              phone: validation.normalized,
            },
          ],
        }),
      });

      const data = await res.json();

      if (!res.ok || !data.ok) {
        showToast(data.error || "Failed to send SMS to the number.", "error");
        return;
      }

      await addDoc(collection(db, "campaigns"), {
        ownerUid: user.uid,
        createdBy: user.uid,
        uploadId: "",
        fileName: "Single USA Number",
        name: directCampaignName,
        message: message.trim(),
        totalRecipients: 1,
        successCount: data.success || 0,
        failedCount: data.failed || 0,
        status: data.failed > 0 ? "completed_with_failures" : "completed",
        createdByName: userName,
        createdAt: serverTimestamp(),
        isDirectSend: true,
        directPhone: validation.normalized,
        followUpEnabled,
        followUpHours: followUpEnabled ? followUpHours : null,
      });

      // Same single-toast-slot issue as handleSendSms - scheduleFollowUp
      // called silently here and folded into one combined message below,
      // instead of firing its own toast right after this one and silently
      // overwriting it before it's ever seen.
      const followUpResult = await scheduleFollowUp({
        idToken,
        campaignName: directCampaignName,
        fileId: "",
        fileName: "Single USA Number",
        recipients: [{ name: "", phone: validation.normalized }],
        silent: true,
      });

      let summary = `Message sent. Sent: ${data.success}, Failed: ${data.failed}.`;
      if (followUpEnabled) {
        summary += followUpResult.ok
          ? ` Follow-up scheduled for ${followUpHours}h from now.`
          : ` Follow-up NOT scheduled: ${followUpResult.error || "unknown error"}.`;
      }

      showToast(
        summary,
        data.failed > 0 || !followUpResult.ok ? "info" : "success"
      );

      setSinglePhoneNumber("");
    } catch (error: any) {
      console.error(error);
      showToast(
        error?.message || "Unexpected error while sending to the number.",
        "error"
      );
    } finally {
      setSendingSingleSms(false);
    }
  };

  const filteredUploads = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) return uploads;

    return uploads.filter((item) => {
      return (
        item.fileName.toLowerCase().includes(term) ||
        item.id.toLowerCase().includes(term) ||
        item.status.toLowerCase().includes(term)
      );
    });
  }, [uploads, searchTerm]);

  const filteredLeads = useMemo(() => {
    const term = leadSearch.trim().toLowerCase();
    // "Update sheet" hides already-dialed leads in the Dialer (never deletes).
    const pool =
      workMode === "dialer" && !showArchived
        ? selectedLeads.filter((l) => !l.archived)
        : selectedLeads;
    const base =
      leadFilter === "interested"
        ? pool.filter((l) => l.interested === true)
        : leadFilter === "answered"
        ? pool.filter((l) => l.dialStatus === "answered")
        : leadFilter === "bad"
        ? pool.filter((l) => l.badNumber === true)
        : leadFilter === "voicemail"
        ? pool.filter((l) => l.voicemail === true)
        : pool;
    if (!term) return base;

    return base.filter((lead) => {
      return (
        String(lead.company || "").toLowerCase().includes(term) ||
        String(lead.email || "").toLowerCase().includes(term) ||
        String(lead.city || "").toLowerCase().includes(term) ||
        String(lead.name || "").toLowerCase().includes(term) ||
        String(lead.phone || "").toLowerCase().includes(term) ||
        String(lead.status || "").toLowerCase().includes(term) ||
        String(lead.validationNote || "").toLowerCase().includes(term) ||
        String(lead.sourceFileName || "").toLowerCase().includes(term)
      );
    });
  }, [selectedLeads, leadSearch, leadFilter, workMode, showArchived]);

  // A call panel action (Interested / Block) updates the matching lead here.
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent).detail as {
        phone: string;
        interested?: boolean;
        blocked?: boolean;
        badNumber?: boolean;
        badPhone?: string;
        voicemail?: boolean;
      };
      if (!d?.phone) return;
      setSelectedLeads((prev) =>
        prev.map((l) => {
          // The call may have been to any of the lead's numbers.
          const matchAny = [l.phone, l.phone2, l.phone3, l.phone4].includes(d.phone);
          if (!matchAny) return l;
          return {
            ...l,
            interested: d.interested ?? l.interested,
            interestedPhone: d.interested ? d.phone : l.interestedPhone,
            badNumber: d.badNumber ?? l.badNumber,
            voicemail: d.voicemail ?? l.voicemail,
            badPhones: d.badPhone
              ? Array.from(new Set([...(l.badPhones || []), d.badPhone]))
              : l.badPhones,
            status:
              d.blocked && l.phone === d.phone
                ? "blocked"
                : d.badNumber
                ? "invalid"
                : l.status,
          };
        })
      );
    };
    const onNumStatus = (e: Event) => {
      const d = (e as CustomEvent).detail as { id: string; key: string; outcome: string };
      setSelectedLeads((prev) =>
        prev.map((l) =>
          l.id === d.id ? { ...l, numStatus: { ...(l.numStatus || {}), [d.key]: d.outcome } } : l
        )
      );
    };
    window.addEventListener("number-status", onNumStatus);
    window.addEventListener("lead-disposition", handler);
    return () => {
      window.removeEventListener("lead-disposition", handler);
      window.removeEventListener("number-status", onNumStatus);
    };
  }, []);

  // Large uploads (thousands of leads) rendered every row at once, which
  // made this list very slow. Paginate instead, same pattern as /blacklisted.
  const LEADS_PAGE_SIZE = 50;

  const leadTotalPages = Math.max(
    1,
    Math.ceil(filteredLeads.length / LEADS_PAGE_SIZE)
  );

  const pagedLeads = useMemo(() => {
    const start = (leadPage - 1) * LEADS_PAGE_SIZE;
    return filteredLeads.slice(start, start + LEADS_PAGE_SIZE);
  }, [filteredLeads, leadPage]);

  const totalRecipients = selectedLeads.filter(
    (lead) => String(lead.status || "").toLowerCase() === "verified"
  ).length;
  const totalUploads = uploads.length;
  const totalValidNumbers = uploads.reduce(
    (sum, item) => sum + (item.validPhoneRows || 0),
    0
  );

  if (checking) {
    return <LoadingScreen />;
  }

  return (
    <>
      <GlobalStyles />

      {sendProgress && sendProgress.totalChunks > 1 ? (
        <div style={sendOverlayBackdropStyle}>
          <div style={sendOverlayCardStyle}>
            <div style={sendOverlaySpinnerStyle} />
            <div style={sendOverlayTitleStyle}>Sending your messages...</div>
            <div style={sendOverlaySubtitleStyle}>
              Batch {sendProgress.chunkIndex} of {sendProgress.totalChunks} &middot;{" "}
              {sendProgress.sentSoFar} / {sendProgress.totalLeads} sent
            </div>
            <div style={sendOverlayTrackStyle}>
              <div
                style={{
                  ...sendOverlayFillStyle,
                  width: `${Math.min(
                    100,
                    (sendProgress.sentSoFar / Math.max(sendProgress.totalLeads, 1)) * 100
                  )}%`,
                }}
              />
            </div>
            <div style={sendOverlayWarningStyle}>
              Do not close or refresh this page until this finishes - a large
              send goes out in waves from your browser, and closing the tab
              pauses whatever hasn&apos;t gone out yet.
            </div>
          </div>
        </div>
      ) : null}

      {toastOpen ? (
        <div
          style={{
            ...toastStyle,
            ...(toastType === "success"
              ? toastSuccessStyle
              : toastType === "error"
              ? toastErrorStyle
              : toastInfoStyle),
          }}
        >
          <div
            style={{
              ...toastDotStyle,
              background:
                toastType === "success"
                  ? "#34d399"
                  : toastType === "error"
                  ? "#f87171"
                  : "#22d3ee",
            }}
          />
          <div style={{ flex: 1 }}>
            <div style={toastTitleStyle}>
              {toastType === "success"
                ? "Success"
                : toastType === "error"
                ? "Something went wrong"
                : "System update"}
            </div>
            <div style={toastMessageStyle}>{toastMessage}</div>
          </div>
          <button onClick={() => setToastOpen(false)} style={toastCloseStyle}>
            ×
          </button>
        </div>
      ) : null}

      {showEmailComingSoon ? (
        <div
          style={comingSoonOverlayStyle}
          onClick={() => setShowEmailComingSoon(false)}
        >
          <div
            style={comingSoonCardStyle}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={comingSoonIconStyle}>📧</div>
            <h3 style={comingSoonTitleStyle}>Email Marketing</h3>
            <p style={comingSoonTextStyle}>
              This is in progress - we&apos;re building it now and expect to
              have it ready within the next few days. Stay tuned!
            </p>
            <button
              onClick={() => setShowEmailComingSoon(false)}
              style={comingSoonCloseButtonStyle}
              type="button"
            >
              Got it
            </button>
          </div>
        </div>
      ) : null}

      {isBusy ? (
        <div style={busyOverlayStyle}>
          <div style={busyCardStyle}>
            <div style={busySpinnerRingStyle}>
              <div style={busySpinnerInnerStyle} />
            </div>

            <h3 style={busyTitleStyle}>
              {uploading
                ? "Uploading and importing file..."
                : sendingSms
                ? "Sending SMS campaign..."
                : sendingSingleSms
                ? "Sending to one USA number..."
                : "Please wait..."}
            </h3>

            <p style={busyTextStyle}>
              {uploading
                ? "The system is reading your CSV, validating US numbers, and saving leads."
                : sendingSms
                ? "The system is processing verified recipients and sending messages. Please do not close this page."
                : sendingSingleSms
                ? "The system is sending your message directly to the entered USA number. Please do not close this page."
                : "The system is busy."}
            </p>

            {uploading ? (
              <div style={{ marginTop: 16, width: "100%" }}>
                <div
                  style={{
                    height: 10,
                    borderRadius: 999,
                    background: "rgba(255,255,255,0.15)",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${
                        uploadProgress && uploadProgress.total > 0
                          ? Math.round((uploadProgress.done / uploadProgress.total) * 100)
                          : 3
                      }%`,
                      background: "#5eead4",
                      borderRadius: 999,
                      transition: "width 0.3s ease",
                    }}
                  />
                </div>
                <p style={{ ...busyTextStyle, marginTop: 8, fontWeight: 700 }}>
                  {uploadProgress && uploadProgress.total > 0
                    ? `${Math.round(
                        (uploadProgress.done / uploadProgress.total) * 100
                      )}% - ${uploadProgress.done.toLocaleString()} of ${uploadProgress.total.toLocaleString()} leads saved`
                    : "Reading file..."}
                </p>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <main style={pageStyle}>
        <div style={pageShellStyle}>
          <aside style={sidebarStyle}>
            <div>
              <div style={brandWrapStyle}>
                <div style={brandIconStyle}>N</div>
                <div>
                  <div style={brandTitleStyle}>Nexgen SMS</div>
                  <div style={brandSubStyle}>Admin Portal</div>
                </div>
              </div>

              <div style={adminMiniCardStyle}>
                <div style={avatarStyle}>
                  {userName?.slice(0, 1)?.toUpperCase() || "U"}
                </div>
                <div>
                  <div style={sidebarSmallLabelStyle}>Signed in as</div>
                  <div style={sidebarAdminNameStyle}>{userName}</div>
                </div>
              </div>

              <div style={sidebarRepliesWrapStyle}>
                <ModeSwitch current={workMode} />
              </div>

              <div style={sidebarRepliesWrapStyle}>
                <div style={twilioNumberCardStyle}>
                  <div style={twilioNumberTopRowStyle}>
                    <div style={twilioNumberIconStyle}>☎</div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={sidebarRepliesTitleStyle}>
                        Twilio SMS Number
                      </div>
                      <div style={twilioNumberValueStyle}>
                        {twilioNumber
                          ? formatUSPhoneDisplay(twilioNumber)
                          : "Not assigned yet"}
                      </div>
                    </div>
                  </div>

                  {twilioNumber ? (
                    <button
                      type="button"
                      onClick={handleCopyTwilioNumber}
                      style={twilioNumberCopyButtonStyle}
                    >
                      Copy number
                    </button>
                  ) : (
                    <div style={twilioNumberHintStyle}>
                      Contact support to get a number assigned.
                    </div>
                  )}
                </div>
              </div>

              {workMode === "dialer" ? (
                <div style={sidebarRepliesWrapStyle}>
                  <CallNumberCard />
                </div>
              ) : null}

              <div style={sidebarRepliesWrapStyle}>
                <TwilioBalanceCard />
              </div>

              <BillingNavCard />

              <div style={sidebarRepliesWrapStyle}>
                <Link
                  href={workMode === "dialer" ? "/dialer/replies" : "/replies"}
                  style={{
                    ...sidebarRepliesCardStyle,
                    animation: "repliesShine 3s ease-in-out infinite",
                    position: "relative",
                  }}
                >
                  <RepliesNavBadge />
                  <div style={sidebarRepliesIconStyle}>↩</div>
                  <div>
                    <div style={sidebarRepliesTitleStyle}>
                      {workMode === "dialer" ? "Call Leads / Follow-Up" : "Replies"}
                    </div>
                    <div style={sidebarRepliesTextStyle}>
                      {workMode === "dialer" ? "Interested, called & voicemail leads" : "Open incoming messages"}
                    </div>
                  </div>
                </Link>
              </div>

              {workMode === "sms" ? (
              <div style={sidebarRepliesWrapStyle}>
                <Link href="/templates" style={sidebarRepliesCardStyle}>
                  <div style={sidebarRepliesIconStyle}>✎</div>
                  <div>
                    <div style={sidebarRepliesTitleStyle}>Templates</div>
                    <div style={sidebarRepliesTextStyle}>
                      Set up saved message templates
                    </div>
                  </div>
                </Link>
              </div>
              ) : null}

              <div style={sidebarRepliesWrapStyle}>
                <button
                  onClick={handleBlacklistedNumbers}
                  style={sidebarSupportCardStyle}
                  type="button"
                >
                  <div style={sidebarSupportIconStyle}>⛔</div>
                  <div style={{ textAlign: "left" }}>
                    <div style={sidebarRepliesTitleStyle}>
                      Black Listed Numbers
                    </div>
                    <div style={sidebarRepliesTextStyle}>
                      View STOP opt-out numbers
                    </div>
                  </div>
                </button>
              </div>

              <div style={sidebarRepliesWrapStyle}>
                <button
                  onClick={handleContactSupport}
                  style={sidebarSupportCardStyle}
                  type="button"
                >
                  <div style={sidebarSupportIconStyle}>?</div>
                  <div style={{ textAlign: "left" }}>
                    <div style={sidebarRepliesTitleStyle}>Contact Support</div>
                    <div style={sidebarRepliesTextStyle}>
                      Get help for admin portal setup
                    </div>
                  </div>
                </button>
              </div>

              <div style={sidebarRepliesWrapStyle}>
                <Link href="/help" style={sidebarRepliesCardStyle}>
                  <div style={sidebarRepliesIconStyle}>🎧</div>
                  <div>
                    <div style={sidebarRepliesTitleStyle}>Help Center</div>
                    <div style={sidebarRepliesTextStyle}>
                      Ask a question, get instant help
                    </div>
                  </div>
                </Link>
              </div>

            </div>

            <div style={sidebarBottomLogoutWrapStyle}>
              <div style={{ display: "grid", gap: 12 }}>
                <Link href="/logs" style={sidebarSecondaryLinkButtonStyle}>
                  Logs
                </Link>

                <Link href="/stats" style={sidebarSecondaryLinkButtonStyle}>
                  Stats
                </Link>


                <button onClick={handleLogout} style={sidebarLogoutButtonStyle}>
                  Logout
                </button>
              </div>
            </div>
          </aside>

          <section key={workMode} style={{ ...contentStyle, animation: "modeFadeIn 0.25s ease" }}>
            <div style={heroCardStyle}>
              <div style={heroOverlayStyle} />
              <div style={heroInnerStyle}>
                <div>
                  <div style={heroBadgeStyle}>
                    {workMode === "dialer" ? "Dialer" : "Messaging"}
                  </div>
                  <h1 style={heroTitleStyle}>
                    {workMode === "dialer" ? "Dialer Workspace" : "Fintech SMS Dashboard"}
                  </h1>
                  <p style={heroTextStyle}>
                    Upload lead files, review imported recipients, validate US
                    numbers, and launch campaigns from one clean control center.
                  </p>
                </div>

                <div style={{ ...heroTopControlsStyle, flexWrap: "wrap" }}>
                  <div style={searchBarStyle}>
                    <span style={{ fontSize: 18, opacity: 0.8 }}>⌕</span>
                    <input
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      placeholder="Search files by name, uuid, or status"
                      style={searchInputStyle}
                    />
                  </div>

                  <button
                    onClick={handlePickFile}
                    disabled={uploading || sendingSms || sendingSingleSms}
                    style={{
                      ...heroPrimaryButtonStyle,
                      opacity:
                        uploading || sendingSms || sendingSingleSms ? 0.7 : 1,
                      cursor:
                        uploading || sendingSms || sendingSingleSms
                          ? "not-allowed"
                          : "pointer",
                    }}
                  >
                    {uploading ? "Uploading..." : "Upload CSV / Excel"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowImportHelp((v) => !v)}
                    style={{
                      ...heroPrimaryButtonStyle,
                      background: "#facc15",
                      color: "#1f2937",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      boxShadow: "0 8px 20px rgba(250,204,21,0.45)",
                    }}
                  >
                    {showImportHelp ? "✕ Hide file format" : "ⓘ File format help"}
                  </button>
                </div>

                {showImportHelp ? (
                  <div
                    style={{
                      margin: "12px 0",
                      padding: 16,
                      borderRadius: 16,
                      background: "rgba(255,255,255,0.12)",
                      color: "#fff",
                      fontSize: 14,
                      lineHeight: 1.5,
                    }}
                  >
                    <div style={{ fontWeight: 800, marginBottom: 6 }}>
                      Put these headers in row 1 of your .csv or .xlsx file
                    </div>
                    <div style={{ overflowX: "auto", marginBottom: 10 }}>
                      <table style={{ borderCollapse: "collapse", background: "#fff", color: "#111" }}>
                        <thead>
                          <tr>
                            {IMPORT_HEADERS.map((h) => (
                              <th
                                key={h}
                                style={{
                                  border: "1px solid #d1d5db",
                                  padding: "6px 10px",
                                  fontSize: 13,
                                  whiteSpace: "nowrap",
                                  background: h === "Phone" ? "#dcfce7" : "#f3f4f6",
                                }}
                              >
                                {h}
                              </th>
                            ))}
                          </tr>
                        </thead>
                      </table>
                    </div>
                    <div>
                      Only a phone column is required (Phone, Phone Number, Business Phone Number,
                      Mobile or Cell all work). Every other column is optional and is picked up
                      automatically when the header contains the same words - for example
                      &quot;Merchant name&quot;, &quot;Company/Business Name&quot;, &quot;Email&quot;,
                      &quot;Zip&quot;, &quot;Monthly Revenue&quot;. Use US numbers; 10 digits is fine.
                    </div>
                    <button
                      type="button"
                      onClick={downloadSampleHeaders}
                      style={{
                        marginTop: 10,
                        border: "none",
                        borderRadius: 10,
                        padding: "8px 14px",
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      Download blank template
                    </button>
                  </div>
                ) : null}

                <div style={statsGridStyle}>
                  <StatCard
                    label="Imported Files"
                    value={String(totalUploads)}
                    accent="rgba(255,255,255,0.18)"
                  />
                  <StatCard
                    label="Valid Numbers"
                    value={String(totalValidNumbers)}
                    accent="rgba(255,255,255,0.18)"
                  />
                  <StatCard
                    label="Selected Recipients"
                    value={String(totalRecipients)}
                    accent="rgba(255,255,255,0.18)"
                  />
                  <StatCard
                    label="Selected File"
                    value={selectedUpload?.fileName || "-"}
                    accent="rgba(255,255,255,0.18)"
                    compact
                  />
                </div>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv,.xlsx,.pdf,application/pdf"
                onChange={handleCsvUpload}
                style={{ display: "none" }}
              />
            </div>

            <div
              style={
                workMode === "dialer"
                  ? { ...mainGridStyle, gridTemplateColumns: "1fr" }
                  : mainGridStyle
              }
            >
              <div style={leftColumnStyle}>
                <section style={panelStyle}>
                  <div style={panelHeaderStyle}>
                    <div>
                      <h2 style={panelTitleStyle}>Imported Files</h2>
                      <p style={panelDescStyle}>
                        {workMode === "dialer"
                          ? "Pick one imported file to load its leads into the dialer."
                          : "Pick one imported file to load all leads into the SMS portal."}
                      </p>
                    </div>

                    <button
                      onClick={() => loadUploads()}
                      style={secondaryButtonStyle}
                    >
                      Refresh
                    </button>
                  </div>

                  {loadingUploads ? (
                    <EmptyState text="Loading files..." />
                  ) : filteredUploads.length === 0 ? (
                    <EmptyState text="No imported files found." />
                  ) : (
                    <div style={{ display: "grid", gap: 8 }}>
                      {filteredUploads.map((upload, uploadIdx) => {
                        const selected = selectedUploadId === upload.id;
                        const tone = statusChipTone(upload.status);

                        return (
                          <div
                            key={upload.id}
                            style={{
                              ...fileCardStyle,
                              // Selected file = green; unselected = plain grey.
                              padding: "12px 16px",
                              borderRadius: 14,
                              border: selected
                                ? "2px solid #16a34a"
                                : "1px solid rgba(15, 23, 42, 0.08)",
                              background: selected
                                ? "linear-gradient(135deg, #f0fdf4, #dcfce7)"
                                : "#f8fafc",
                              boxShadow: selected
                                ? "0 6px 18px rgba(22, 163, 74, 0.16)"
                                : "none",
                              opacity: selected ? 1 : 0.9,
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 14,
                                flexWrap: "wrap",
                                cursor: "pointer",
                              }}
                              onClick={() => setSelectedUploadId(upload.id)}
                            >
                              <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                                <div
                                  style={{
                                    display: "flex",
                                    alignItems: "center",
                                    gap: 8,
                                    fontSize: 16,
                                    fontWeight: 800,
                                    color: "#0f172a",
                                  }}
                                >
                                  <span
                                    style={{
                                      background: selected ? "#16a34a" : "#e2e8f0",
                                      color: selected ? "#fff" : "#475569",
                                      borderRadius: 8,
                                      minWidth: 26,
                                      whiteSpace: "nowrap",
                                      textAlign: "center",
                                      padding: "2px 6px",
                                      fontSize: 13,
                                      fontWeight: 800,
                                    }}
                                  >
                                    Sheet {upload.sheetNo ?? uploadIdx + 1}
                                  </span>
                                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {upload.fileName}
                                  </span>
                                  <span
                                    style={{
                                      background: tone.bg,
                                      color: tone.text,
                                      border: `1px solid ${tone.border}`,
                                      borderRadius: 999,
                                      padding: "2px 9px",
                                      fontSize: 11,
                                      fontWeight: 700,
                                      textTransform: "capitalize",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {upload.status || "imported"}
                                  </span>
                                </div>
                                <div style={{ fontSize: 13, color: "#64748b", marginTop: 3 }}>
                                  {upload.createdAtLabel} · {upload.totalRows} rows · {upload.validPhoneRows} valid phones
                                </div>
                              </div>

                              <div
                                style={{ display: "flex", gap: 8, alignItems: "center" }}
                                onClick={(e) => e.stopPropagation()}
                              >
                                {!selected ? (
                                  <button
                                    onClick={() => setSelectedUploadId(upload.id)}
                                    style={compactBtn("#0f766e", "#fff")}
                                  >
                                    Select
                                  </button>
                                ) : null}
                                <button
                                  onClick={() => handleMoveUpload(upload.id)}
                                  disabled={movingUploadId === upload.id}
                                  style={{
                                    ...compactBtn("#f1f5f9", "#334155"),
                                    opacity: movingUploadId === upload.id ? 0.65 : 1,
                                  }}
                                >
                                  {movingUploadId === upload.id
                                    ? "Moving..."
                                    : workMode === "sms"
                                    ? "Move to Dialer"
                                    : "Move to Messaging"}
                                </button>
                                <button
                                  onClick={() => handleDeleteUpload(upload.id)}
                                  disabled={deletingUploadId === upload.id}
                                  title="Delete file"
                                  style={{
                                    ...compactBtn("#fee2e2", "#b91c1c"),
                                    opacity: deletingUploadId === upload.id ? 0.65 : 1,
                                  }}
                                >
                                  {deletingUploadId === upload.id ? "Deleting..." : "Delete"}
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section style={panelStyle}>
                  <div style={panelHeaderStyle}>
                    <div>
                      <h2 style={panelTitleStyle}>Leads in Selected File</h2>
                      <p style={panelDescStyle}>
                        Review all numbers before sending.
                      </p>
                    </div>

                    <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                      <input
                        value={leadSearch}
                        onChange={(e) => setLeadSearch(e.target.value)}
                        placeholder="Search leads"
                        style={inlineSearchInputStyle}
                      />
                      {(workMode === "dialer" ? (["interested", "answered", "voicemail", "bad"] as const) : []).map((f) => (
                        <button
                          key={f}
                          onClick={() => setLeadFilter((cur) => (cur === f ? "all" : f))}
                          style={{
                            ...secondaryButtonStyle,
                            ...(leadFilter === f
                              ? { background: "#16a34a", color: "#fff", border: "1px solid #16a34a" }
                              : {}),
                          }}
                        >
                          {f === "interested"
                            ? "★ Interested"
                            : f === "bad"
                            ? "Wrong / Disconnected"
                            : f === "voicemail"
                            ? "Voicemail"
                            : "Answered"}
                        </button>
                      ))}
                      {workMode === "dialer" && selectedLeads.some((l) => l.archived) ? (
                        <button
                          onClick={() => setShowArchived((v) => !v)}
                          style={secondaryButtonStyle}
                        >
                          {showArchived
                            ? "Hide removed"
                            : `Show removed (${selectedLeads.filter((l) => l.archived).length})`}
                        </button>
                      ) : null}
                      {workMode === "dialer" ? <DialPadButton style={secondaryButtonStyle} /> : null}
                      <button
                        onClick={() =>
                          selectedUploadId && loadLeadsForUpload(selectedUploadId)
                        }
                        style={secondaryButtonStyle}
                      >
                        Refresh
                      </button>
                    </div>
                  </div>

                  {loadingSelectedLeads ? (
                    <EmptyState text="Loading selected leads..." />
                  ) : !selectedUploadId ? (
                    <EmptyState text="Select a file first." />
                  ) : filteredLeads.length === 0 ? (
                    <EmptyState text="No leads found in selected file." />
                  ) : (
                    <>
                    {workMode === "dialer" ? (
                    <AutoDialer
                      leads={filteredLeads}
                      onProgress={setDialProgress}
                      resetKey={selectedUploadId}
                      onUpdateSheet={updatingSheet ? undefined : () => void handleUpdateSheet()}
                      updatableCount={
                        selectedLeads.filter(
                          (l) => !l.archived && (l.dialStatus || l.voicemail || l.badNumber)
                        ).length
                      }
                      onSaved={(id, outcome) =>
                        setSelectedLeads((prev) =>
                          prev.map((l) =>
                            l.id === id
                              ? { ...l, dialStatus: outcome || "", ...(outcome ? {} : { numStatus: {} }) }
                              : l
                          )
                        )
                      }
                    />
                    ) : null}
                    <div style={tableWrapStyle}>
                      <table
                        style={
                          workMode === "dialer"
                            ? { ...tableStyle, tableLayout: "fixed", minWidth: 940 }
                            : tableStyle
                        }
                      >
                        {workMode === "dialer" ? (
                          <colgroup>
                            <col style={{ width: "24%" }} />
                            <col style={{ width: "26%" }} />
                            <col style={{ width: "32%" }} />
                            <col style={{ width: "18%" }} />
                          </colgroup>
                        ) : null}
                        <thead>
                          <tr>
                            <th style={thStyle}>{workMode === "dialer" ? "Name" : "Name / Company"}</th>
                            {workMode === "dialer" ? <th style={thStyle}>Business</th> : null}
                            <th style={thStyle}>Phone</th>
                            {workMode === "dialer" ? <th style={thStyle}>Call Status</th> : null}
                            {workMode !== "dialer" ? (
                              <>
                                <th style={thStyle}>Email</th>
                                <th style={thStyle}>Location</th>
                                <th style={thStyle}>Revenue</th>
                                <th style={thStyle}>Status</th>
                                <th style={thStyle}>Validation</th>
                              </>
                            ) : null}
                          </tr>
                        </thead>
                        <tbody>
                          {pagedLeads.map((lead) => {
                            const tone = statusChipTone(lead.status);
                            return (
                              <tr
                                key={lead.id}
                                style={
                                  dialProgress.currentId === lead.id
                                    ? { background: "rgba(34,197,94,0.16)" }
                                    : undefined
                                }
                              >
                                <td style={tdStyle}>
                                  <div
                                    style={
                                      workMode === "dialer"
                                        ? { fontWeight: 700, display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8 }
                                        : { fontWeight: 700 }
                                    }
                                  >
                                    <button
                                      type="button"
                                      title="Edit this lead"
                                      onClick={() => setEditLeadId(lead.id)}
                                      style={{
                                        border: "1px solid #cbd5e1",
                                        background: "#f1f5f9",
                                        cursor: "pointer",
                                        marginRight: workMode === "dialer" ? 0 : 10,
                                        padding: "6px 12px",
                                        borderRadius: 999,
                                        fontSize: 13,
                                        fontWeight: 800,
                                        color: "#0f172a",
                                      }}
                                    >
                                      ✎ Edit
                                    </button>
                                    <span style={{ overflowWrap: "anywhere" }}>
                                      {workMode === "dialer" ? lead.name || "-" : lead.name || lead.company || "-"}
                                    </span>
                                    {lead.interested ? (
                                      <span style={{ marginLeft: 8, color: "#16a34a", fontSize: 12 }}>
                                        ★ Interested
                                      </span>
                                    ) : null}
                                  </div>
                                  {workMode !== "dialer" && lead.name && lead.company ? (
                                    <div style={{ fontSize: 12, opacity: 0.7 }}>{lead.company}</div>
                                  ) : null}
                                </td>
                                {workMode === "dialer" ? (
                                  <td style={{ ...tdStyle, fontWeight: 700, overflowWrap: "anywhere", lineHeight: 1.35 }}>
                                    {lead.company || "-"}
                                  </td>
                                ) : null}
                                <td style={tdStyle}>
                                  <div style={{ display: "flex", alignItems: "flex-start", gap: 14 }}>
                                    <div style={{ display: "grid", gap: 6 }}>
                                      {[lead.phone, lead.phone2, lead.phone3, lead.phone4].map((num, idx) => {
                                        if (!num) return null;
                                        const bad = (lead.badPhones || []).includes(num);
                                        return (
                                          <div key={idx} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                            <span
                                              style={{
                                                fontSize: 11,
                                                fontWeight: 800,
                                                color: "#64748b",
                                                width: 22,
                                              }}
                                            >
                                              P{idx + 1}
                                            </span>
                                            <span
                                              style={{
                                                textDecoration: bad ? "line-through" : undefined,
                                                opacity: bad ? 0.5 : 1,
                                                minWidth: 118,
                                              }}
                                            >
                                              {num}
                                            </span>
                                            {workMode === "dialer" && !bad ? (
                                              <CallButton
                                                phone={num}
                                                size={26}
                                                name={lead.name}
                                                company={lead.company}
                                              />
                                            ) : null}
                                            {workMode === "dialer" && !bad ? (() => {
                                              const st = (lead.numStatus || {})[String(num).replace(/\D/g, "")];
                                              if (!st) return null;
                                              const tones: Record<string, [string, string]> = {
                                                answered: ["#dcfce7", "#15803d"],
                                                "no answer": ["#fef3c7", "#b45309"],
                                                failed: ["#fee2e2", "#b91c1c"],
                                                skipped: ["#e5e7eb", "#4b5563"],
                                              };
                                              const [bg, fg] = tones[st] || tones.skipped;
                                              return (
                                                <span style={{ background: bg, color: fg, borderRadius: 999, padding: "3px 9px", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>
                                                  {st === "answered" ? "Answered" : st === "no answer" ? "No answer" : st === "failed" ? "Failed" : "Skipped"}
                                                </span>
                                              );
                                            })() : null}
                                            {workMode === "dialer" && !bad ? (() => {
                                              const isFav =
                                                lead.interested === true &&
                                                (lead.interestedPhone ? lead.interestedPhone === num : idx === 0);
                                              return (
                                                <button
                                                  type="button"
                                                  title={isFav ? "Interested lead" : "Mark this number as an interested lead"}
                                                  disabled={isFav}
                                                  onClick={() => {
                                                    void markInterested(num).catch((e) => {
                                                      console.error("markInterested failed", e);
                                                      showToast("Could not mark as interested.", "error");
                                                    });
                                                  }}
                                                  style={{
                                                    border: "none",
                                                    background: "transparent",
                                                    cursor: isFav ? "default" : "pointer",
                                                    fontSize: 22,
                                                    lineHeight: 1,
                                                    color: isFav ? "#f59e0b" : "#9ca3af",
                                                  }}
                                                >
                                                  {isFav ? "★" : "☆"}
                                                </button>
                                              );
                                            })() : null}
                                            {bad ? (
                                              <span style={{ fontSize: 11, color: "#c2410c", fontWeight: 700 }}>
                                                wrong
                                              </span>
                                            ) : null}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                </td>
                                {workMode === "dialer" ? (
                                <td style={tdStyle}>
                                  {(() => {
                                    const dialing = dialProgress.currentId === lead.id;
                                    const outcome =
                                      dialProgress.outcomes[lead.id] || lead.dialStatus || "";
                                    const chip = (text: string, bg: string, color: string) => (
                                      <span
                                        style={{
                                          background: bg,
                                          color,
                                          borderRadius: 999,
                                          padding: "6px 10px",
                                          fontSize: 13,
                                          fontWeight: 700,
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {text}
                                      </span>
                                    );
                                    if (dialing) return chip("Dialing now...", "#dcfce7", "#15803d");
                                    if (lead.badNumber)
                                      return chip("Wrong / disconnected", "#ffedd5", "#c2410c");
                                    if (lead.voicemail)
                                      return chip("Voicemail", "#ede9fe", "#6d28d9");
                                    if (outcome === "answered")
                                      return chip("Called - answered", "#dcfce7", "#15803d");
                                    if (outcome === "no answer")
                                      return chip("Called - no answer", "#fef3c7", "#b45309");
                                    if (outcome === "failed")
                                      return chip("Called - failed", "#fee2e2", "#b91c1c");
                                    if (outcome === "skipped")
                                      return chip("Skipped", "#e5e7eb", "#4b5563");
                                    return chip("Not dialed yet", "#f1f5f9", "#64748b");
                                  })()}
                                </td>
                                ) : null}
                                {workMode !== "dialer" ? (
                                  <>
                                <td style={tdStyle}>{lead.email || "-"}</td>
                                <td style={tdStyle}>
                                  {[lead.city, [lead.state, lead.zip].filter(Boolean).join(" ")]
                                    .filter(Boolean)
                                    .join(", ") || "-"}
                                </td>
                                <td style={tdStyle}>{lead.monthlyRevenue || "-"}</td>
                                <td style={tdStyle}>
                                  <span
                                    style={{
                                      background: tone.bg,
                                      color: tone.text,
                                      border: `1px solid ${tone.border}`,
                                      borderRadius: 999,
                                      padding: "6px 10px",
                                      fontSize: 13,
                                      fontWeight: 700,
                                      textTransform: "capitalize",
                                    }}
                                  >
                                    {lead.status || "-"}
                                  </span>
                                </td>
                                <td style={tdStyle}>
                                  {lead.validationNote || "-"}
                                </td>
                                  </>
                                ) : null}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    </>
                  )}

                  {mapRequest ? (
                    <ColumnMapModal
                      fileName={mapRequest.fileName}
                      headers={mapRequest.headers}
                      rows={mapRequest.rows}
                      onConfirm={mapRequest.onConfirm}
                      onCancel={mapRequest.onCancel}
                    />
                  ) : null}

                  {editLeadId && selectedLeads.find((l) => l.id === editLeadId) ? (
                    <LeadEditModal
                      lead={selectedLeads.find((l) => l.id === editLeadId)!}
                      validatePhone={getUSPhoneValidation}
                      onClose={() => setEditLeadId("")}
                      onSaved={(id, patch) =>
                        setSelectedLeads((prev) =>
                          prev.map((l) => (l.id === id ? { ...l, ...patch } : l))
                        )
                      }
                    />
                  ) : null}

                  {filteredLeads.length > 0 ? (
                    <div style={leadsPaginationRowStyle}>
                      <span style={leadsPaginationLabelStyle}>
                        Page {leadPage} of {leadTotalPages} &middot;{" "}
                        {filteredLeads.length} total
                      </span>

                      <div style={{ display: "flex", gap: 10 }}>
                        <button
                          onClick={() => setLeadPage((p) => Math.max(1, p - 1))}
                          disabled={leadPage <= 1}
                          style={{
                            ...leadsPaginationButtonStyle,
                            ...(leadPage <= 1
                              ? leadsPaginationButtonDisabledStyle
                              : null),
                          }}
                          type="button"
                        >
                          Previous
                        </button>
                        <button
                          onClick={() =>
                            setLeadPage((p) => Math.min(leadTotalPages, p + 1))
                          }
                          disabled={leadPage >= leadTotalPages}
                          style={{
                            ...leadsPaginationButtonStyle,
                            ...(leadPage >= leadTotalPages
                              ? leadsPaginationButtonDisabledStyle
                              : null),
                          }}
                          type="button"
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  ) : null}
                </section>
              </div>

              {workMode === "sms" ? (
              <div style={rightColumnStyle}>
                <section style={panelStyle}>
                  <div style={panelHeaderStyle}>
                    <div>
                      <h2 style={panelTitleStyle}>SMS Portal</h2>
                      <p style={panelDescStyle}>
                        Create a campaign and send the message to all verified US
                        recipients in the selected file.
                      </p>
                    </div>
                  </div>

                  <div style={composeTopGridStyle}>
                    <InfoPanel
                      label="Selected File"
                      value={selectedUpload?.fileName || "-"}
                    />
                    <InfoPanel
                      label="File UUID"
                      value={selectedUpload?.id || "-"}
                    />
                    <InfoPanel
                      label="Recipients"
                      value={String(totalRecipients)}
                    />
                  </div>

                  <div style={templatePickerWrapStyle}>
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <label style={fieldLabelStyle}>Load a saved template</label>
                      <select
                        value={selectedTemplateId}
                        onChange={handleTemplateSelect}
                        style={templateSelectStyle}
                        disabled={loadingTemplates}
                      >
                        <option value="">
                          {loadingTemplates
                            ? "Loading templates..."
                            : templates.length
                            ? "Choose a saved template"
                            : "No templates saved yet"}
                        </option>
                        {templates.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <Link href="/templates" style={manageTemplatesLinkStyle}>
                      Manage templates
                    </Link>
                  </div>

                  <div style={{ marginTop: 18 }}>
                    <label style={fieldLabelStyle}>Campaign Name</label>
                    <input
                      value={campaignName}
                      onChange={(e) => setCampaignName(e.target.value)}
                      placeholder="Example: March Promo Batch"
                      style={fieldInputStyle}
                    />
                  </div>

                  <div style={{ marginTop: 18 }}>
                    <label style={fieldLabelStyle}>SMS Message</label>
                    <textarea
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      placeholder={
                        'Write your message here and save it, or select a saved template above.\n\nRemember to include "Reply STOP to opt out, HELP for help." in the first text.'
                      }
                      rows={8}
                      style={fieldTextareaStyle}
                    />
                  </div>

                  <div style={messageHintStyle}>
                    <span>Characters:</span>
                    <strong>{message.length}</strong>
                  </div>

                  <div style={followUpCardStyle}>
                    <label style={followUpCheckboxRowStyle}>
                      <input
                        type="checkbox"
                        checked={followUpEnabled}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setFollowUpEnabled(checked);
                          const uid = auth.currentUser?.uid;
                          if (uid) {
                            void persistFollowUpSettings(uid, {
                              followUpEnabled: checked,
                            });
                          }
                        }}
                        style={followUpCheckboxStyle}
                      />
                      <div>
                        <div style={followUpCheckboxTitleStyle}>
                          Send an automated follow-up message
                        </div>
                        <div style={followUpCheckboxSubStyle}>
                          Automatically re-message recipients if they haven't
                          replied.
                        </div>
                      </div>
                    </label>

                    {followUpEnabled ? (
                      <div style={followUpBodyStyle}>
                        <div>
                          <label style={fieldLabelStyle}>
                            Follow-up Message
                          </label>
                          <textarea
                            value={followUpMessage}
                            onChange={(e) =>
                              setFollowUpMessage(e.target.value)
                            }
                            rows={4}
                            style={fieldTextareaStyle}
                          />
                        </div>

                        <div style={{ marginTop: 16 }}>
                          <label style={fieldLabelStyle}>Send After</label>
                          <div style={followUpHourOptionsStyle}>
                            {FOLLOW_UP_HOUR_OPTIONS.map((hours) => {
                              const active = followUpHours === hours;
                              return (
                                <button
                                  key={hours}
                                  type="button"
                                  onClick={() => {
                                    setFollowUpHours(hours);
                                    const uid = auth.currentUser?.uid;
                                    if (uid) {
                                      void persistFollowUpSettings(uid, {
                                        followUpHours: hours,
                                      });
                                    }
                                  }}
                                  style={{
                                    ...followUpHourChipStyle,
                                    ...(active
                                      ? followUpHourChipActiveStyle
                                      : null),
                                  }}
                                >
                                  {hours} hour{hours === 1 ? "" : "s"}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div style={sendActionWrapStyle}>
                    <button
                      onClick={handleSendSms}
                      disabled={
                        sendingSms ||
                        uploading ||
                        sendingSingleSms ||
                        !selectedUploadId ||
                        !selectedLeads.some(
                          (lead) =>
                            String(lead.status || "").toLowerCase() ===
                            "verified"
                        ) ||
                        !message.trim()
                      }
                      style={{
                        ...sendButtonStyle,
                        opacity:
                          sendingSms ||
                          uploading ||
                          sendingSingleSms ||
                          !selectedUploadId ||
                          !selectedLeads.some(
                            (lead) =>
                              String(lead.status || "").toLowerCase() ===
                              "verified"
                          ) ||
                          !message.trim()
                            ? 0.55
                            : 1,
                        cursor:
                          sendingSms ||
                          uploading ||
                          sendingSingleSms ||
                          !selectedUploadId ||
                          !selectedLeads.some(
                            (lead) =>
                              String(lead.status || "").toLowerCase() ===
                              "verified"
                          ) ||
                          !message.trim()
                            ? "not-allowed"
                            : "pointer",
                      }}
                    >
                      {sendingSms ? "Sending..." : "Send to Selected File"}
                    </button>

                    <div style={sendHelpTextStyle}>
                      {selectedUploadId
                        ? `Target file: ${
                            selectedUpload?.fileName || selectedUploadId
                          }`
                        : "No file selected"}
                    </div>

                    {sendProgress && sendProgress.totalChunks > 1 ? (
                      <div style={sendProgressCardStyle}>
                        <div style={sendProgressTopRowStyle}>
                          <span style={sendProgressTitleStyle}>
                            Sending batch {sendProgress.chunkIndex} of{" "}
                            {sendProgress.totalChunks}
                          </span>
                          <span style={sendProgressCountStyle}>
                            {sendProgress.sentSoFar} / {sendProgress.totalLeads}
                          </span>
                        </div>
                        <div style={sendProgressTrackStyle}>
                          <div
                            style={{
                              ...sendProgressFillStyle,
                              width: `${Math.min(
                                100,
                                (sendProgress.sentSoFar /
                                  Math.max(sendProgress.totalLeads, 1)) *
                                  100
                              )}%`,
                            }}
                          />
                        </div>
                        <div style={sendProgressWarningStyle}>
                          Keep this tab open until the send finishes - a large
                          send is sent in waves from your browser, so closing
                          the tab pauses whatever hasn&apos;t gone out yet.
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <section style={singleSendCardStyle}>
                    <div>
                      <h3 style={singleSendTitleStyle}>Send to one USA number</h3>
                      <p style={singleSendTextStyle}>
                        Add one valid US phone number and send this message
                        directly.
                      </p>
                    </div>

                    <div style={{ marginTop: 18 }}>
                      <label style={fieldLabelStyle}>US Phone Number</label>
                      <input
                        value={singlePhoneNumber}
                        onChange={(e) => setSinglePhoneNumber(e.target.value)}
                        placeholder="Example: +16625551234"
                        style={singleSendInputStyle}
                      />
                    </div>

                    <div style={{ marginTop: 18 }}>
                      <button
                        onClick={handleSendSingleSms}
                        disabled={
                          sendingSingleSms ||
                          uploading ||
                          !message.trim() ||
                          !getUSPhoneValidation(singlePhoneNumber).valid
                        }
                        style={{
                          ...singleSendButtonStyle,
                          opacity:
                            sendingSingleSms ||
                            uploading ||
                            !message.trim() ||
                            !getUSPhoneValidation(singlePhoneNumber).valid
                              ? 0.55
                              : 1,
                          cursor:
                            sendingSingleSms ||
                            uploading ||
                            !message.trim() ||
                            !getUSPhoneValidation(singlePhoneNumber).valid
                              ? "not-allowed"
                              : "pointer",
                        }}
                      >
                        {sendingSingleSms ? "Sending..." : "Send to One Number"}
                      </button>
                    </div>
                  </section>
                </section>

                <section style={rightMiniPanelStyle}>
                  <h3 style={miniPanelTitleStyle}>Quick Guide</h3>
                  <div style={guideListStyle}>
                    <GuideItem
                      number="1"
                      text="Upload a CSV file containing lead data."
                    />
                    <GuideItem
                      number="2"
                      text="The system validates US numbers as +1 followed by 10 digits."
                    />
                    <GuideItem
                      number="3"
                      text="Only verified US leads will be used for the campaign."
                    />
                    <GuideItem
                      number="4"
                      text="You can also send directly to one USA number from the quick send box."
                    />
                    <GuideItem
                      number="5"
                      text="Enable the follow-up checkbox to automatically re-message recipients after a set number of hours."
                    />
                    <GuideItem
                      number="6"
                      text="Set up reusable templates from the Templates page and load them here in one click."
                    />
                  </div>
                </section>
              </div>
              ) : null}
            </div>
          </section>
        </div>
      </main>
    </>
  );
}

function GlobalStyles() {
  return (
    <style jsx global>{`
      @keyframes pulseScale {
        0% {
          transform: scale(0.96);
          opacity: 0.85;
        }
        50% {
          transform: scale(1);
          opacity: 1;
        }
        100% {
          transform: scale(0.96);
          opacity: 0.85;
        }
      }

      @keyframes toastIn {
        0% {
          opacity: 0;
          transform: translateY(-18px) scale(0.96);
        }
        100% {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
      }

      @keyframes followUpDropIn {
        0% {
          opacity: 0;
          transform: translateY(-8px);
        }
        100% {
          opacity: 1;
          transform: translateY(0);
        }
      }

      @keyframes repliesShine {
        0%,
        100% {
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.08);
          background: rgba(255, 255, 255, 0.1);
        }
        50% {
          box-shadow: 0 0 0 4px rgba(45, 212, 191, 0.35), 0 18px 40px rgba(20, 184, 166, 0.35);
          background: rgba(45, 212, 191, 0.22);
        }
      }

      input::placeholder,
      textarea::placeholder {
        color: #94a3b8;
      }
    `}</style>
  );
}

function StatCard({
  label,
  value,
  accent,
  compact = false,
}: {
  label: string;
  value: string;
  accent: string;
  compact?: boolean;
}) {
  return (
    <div
      style={{
        background: accent,
        border: "1px solid rgba(255,255,255,0.12)",
        borderRadius: 20,
        padding: "18px 18px",
        backdropFilter: "blur(10px)",
        minHeight: compact ? 88 : 96,
      }}
    >
      <div
        style={{
          color: "rgba(236, 254, 255, 0.72)",
          fontSize: 15,
          fontWeight: 600,
        }}
      >
        {label}
      </div>
      <div
        style={{
          marginTop: 10,
          color: "#ffffff",
          fontSize: compact ? 16 : 28,
          fontWeight: 800,
          lineHeight: 1.15,
          wordBreak: "break-word",
        }}
      >
        {value}
      </div>
    </div>
  );
}

function MiniData({ label, value }: { label: string; value: string }) {
  return (
    <div style={miniDataStyle}>
      <div style={miniDataLabelStyle}>{label}</div>
      <div style={miniDataValueStyle}>{value}</div>
    </div>
  );
}

function InfoPanel({ label, value }: { label: string; value: string }) {
  return (
    <div style={infoPanelStyle}>
      <div style={infoPanelLabelStyle}>{label}</div>
      <div style={infoPanelValueStyle}>{value}</div>
    </div>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <div style={emptyStateStyle}>
      <div style={emptyStateIconStyle}>•</div>
      <div style={{ fontSize: 17, color: "#64748b", fontWeight: 600 }}>
        {text}
      </div>
    </div>
  );
}

function GuideItem({ number, text }: { number: string; text: string }) {
  return (
    <div style={guideItemStyle}>
      <div style={guideNumberStyle}>{number}</div>
      <div style={guideTextStyle}>{text}</div>
    </div>
  );
}

const pageStyle: CSSProperties = {
  minHeight: "calc(100vh / var(--ui-zoom, 1))",
  background:
    "radial-gradient(circle at top left, rgba(20,184,166,0.18), transparent 28%), linear-gradient(180deg, #ecfeff 0%, #f8fafc 46%, #f8fafc 100%)",
  color: "#0f172a",
};

const pageShellStyle: CSSProperties = {
  width: "100%",
  minHeight: "calc(100vh / var(--ui-zoom, 1))",
  display: "grid",
  gridTemplateColumns: "320px 1fr",
};

const sidebarStyle: CSSProperties = {
  background: "linear-gradient(180deg, #0f766e 0%, #0b5f59 100%)",
  padding: 24,
  display: "flex",
  flexDirection: "column",
  justifyContent: "space-between",
  gap: 24,
  position: "sticky",
  top: 0,
  minHeight: "calc(100vh / var(--ui-zoom, 1))",
  boxShadow: "inset -1px 0 0 rgba(255,255,255,0.08)",
};

const brandWrapStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 14,
};

const brandIconStyle: CSSProperties = {
  width: 52,
  height: 52,
  borderRadius: 18,
  display: "grid",
  placeItems: "center",
  background: "rgba(255,255,255,0.14)",
  color: "#ffffff",
  fontWeight: 900,
  fontSize: 22,
  boxShadow: "0 10px 25px rgba(0,0,0,0.18)",
};

const brandTitleStyle: CSSProperties = {
  color: "#ffffff",
  fontWeight: 800,
  fontSize: 20,
  lineHeight: 1.1,
};

const brandSubStyle: CSSProperties = {
  marginTop: 4,
  color: "rgba(236, 254, 255, 0.7)",
  fontSize: 15,
};

const adminMiniCardStyle: CSSProperties = {
  marginTop: 24,
  borderRadius: 22,
  padding: 16,
  background: "rgba(255,255,255,0.09)",
  border: "1px solid rgba(255,255,255,0.12)",
  display: "flex",
  alignItems: "center",
  gap: 12,
};

const avatarStyle: CSSProperties = {
  width: 46,
  height: 46,
  borderRadius: "50%",
  display: "grid",
  placeItems: "center",
  background: "#ccfbf1",
  color: "#115e59",
  fontWeight: 800,
  fontSize: 18,
  flexShrink: 0,
};

const sidebarSmallLabelStyle: CSSProperties = {
  color: "rgba(236, 254, 255, 0.68)",
  fontSize: 13,
};

const sidebarAdminNameStyle: CSSProperties = {
  marginTop: 4,
  color: "#ffffff",
  fontSize: 18,
  fontWeight: 800,
};

const sidebarRepliesWrapStyle: CSSProperties = {
  marginTop: 18,
};

const twilioNumberCardStyle: CSSProperties = {
  width: "100%",
  borderRadius: 26,
  padding: "18px 18px",
  background: "rgba(255,255,255,0.10)",
  border: "1px solid rgba(255,255,255,0.16)",
  boxShadow: "0 18px 40px rgba(0,0,0,0.08)",
  backdropFilter: "blur(10px)",
  display: "grid",
  gap: 14,
};

const twilioNumberTopRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 14,
};

const twilioNumberIconStyle: CSSProperties = {
  width: 54,
  height: 54,
  borderRadius: "50%",
  display: "grid",
  placeItems: "center",
  background: "#ccfbf1",
  color: "#115e59",
  fontSize: 22,
  fontWeight: 900,
  flexShrink: 0,
};

const twilioNumberValueStyle: CSSProperties = {
  marginTop: 6,
  color: "#ffffff",
  fontSize: 18,
  fontWeight: 900,
  wordBreak: "break-word",
};

const twilioNumberCopyButtonStyle: CSSProperties = {
  width: "100%",
  border: "1px solid rgba(255,255,255,0.18)",
  borderRadius: 14,
  padding: "10px 14px",
  background: "rgba(255,255,255,0.08)",
  color: "#ffffff",
  fontWeight: 800,
  fontSize: 15,
  cursor: "pointer",
};

const twilioNumberHintStyle: CSSProperties = {
  color: "rgba(236, 254, 255, 0.7)",
  fontSize: 14,
  lineHeight: 1.5,
};

const sidebarRepliesCardStyle: CSSProperties = {
  width: "100%",
  borderRadius: 26,
  padding: "18px 18px",
  background: "rgba(255,255,255,0.10)",
  border: "1px solid rgba(255,255,255,0.16)",
  boxShadow: "0 18px 40px rgba(0,0,0,0.08)",
  backdropFilter: "blur(10px)",
  display: "flex",
  alignItems: "center",
  gap: 14,
  textDecoration: "none",
};

const sidebarSupportCardStyle: CSSProperties = {
  width: "100%",
  border: "1px solid rgba(255,255,255,0.16)",
  borderRadius: 26,
  padding: "18px 18px",
  background: "rgba(255,255,255,0.10)",
  boxShadow: "0 18px 40px rgba(0,0,0,0.08)",
  backdropFilter: "blur(10px)",
  display: "flex",
  alignItems: "center",
  gap: 14,
  cursor: "pointer",
};

const sidebarRepliesIconStyle: CSSProperties = {
  width: 54,
  height: 54,
  borderRadius: "50%",
  display: "grid",
  placeItems: "center",
  background: "#ccfbf1",
  color: "#115e59",
  fontSize: 26,
  fontWeight: 900,
  flexShrink: 0,
};

const sidebarSupportIconStyle: CSSProperties = {
  width: 54,
  height: 54,
  borderRadius: "50%",
  display: "grid",
  placeItems: "center",
  background: "#ccfbf1",
  color: "#115e59",
  fontSize: 24,
  fontWeight: 900,
  flexShrink: 0,
};

const sidebarRepliesTitleStyle: CSSProperties = {
  color: "#ffffff",
  fontSize: 18,
  fontWeight: 900,
  lineHeight: 1.1,
};

const sidebarRepliesTextStyle: CSSProperties = {
  marginTop: 6,
  color: "rgba(236, 254, 255, 0.95)",
  fontSize: 15,
  lineHeight: 1.4,
};

const sidebarBottomLogoutWrapStyle: CSSProperties = {
  display: "grid",
};

const sidebarSecondaryLinkButtonStyle: CSSProperties = {
  width: "100%",
  border: "1px solid rgba(255,255,255,0.16)",
  borderRadius: 16,
  padding: "14px 16px",
  background: "rgba(255,255,255,0.08)",
  color: "#ffffff",
  fontWeight: 800,
  cursor: "pointer",
  textDecoration: "none",
  textAlign: "center",
};

const sidebarLogoutButtonStyle: CSSProperties = {
  width: "100%",
  border: "1px solid rgba(255,255,255,0.16)",
  borderRadius: 16,
  padding: "14px 16px",
  background: "transparent",
  color: "#ffffff",
  fontWeight: 800,
  cursor: "pointer",
};

const contentStyle: CSSProperties = {
  padding: 24,
  display: "grid",
  gap: 20,
};

const heroCardStyle: CSSProperties = {
  position: "relative",
  overflow: "hidden",
  borderRadius: 32,
  background: "linear-gradient(135deg, #0f766e 0%, #0d9488 48%, #14b8a6 100%)",
  boxShadow: "0 30px 80px rgba(13, 148, 136, 0.28)",
};

const heroOverlayStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  background:
    "radial-gradient(circle at top right, rgba(255,255,255,0.18), transparent 24%), radial-gradient(circle at bottom left, rgba(255,255,255,0.08), transparent 28%)",
  pointerEvents: "none",
};

const heroInnerStyle: CSSProperties = {
  position: "relative",
  zIndex: 1,
  padding: 28,
  display: "grid",
  gap: 22,
};

const heroBadgeStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  width: "fit-content",
  borderRadius: 999,
  padding: "8px 14px",
  background: "rgba(255,255,255,0.14)",
  border: "1px solid rgba(255,255,255,0.18)",
  color: "#ecfeff",
  fontSize: 13,
  fontWeight: 800,
  letterSpacing: 0.3,
};

const heroTitleStyle: CSSProperties = {
  margin: "12px 0 0 0",
  color: "#ffffff",
  fontSize: 38,
  lineHeight: 1.05,
  fontWeight: 900,
};

const heroTextStyle: CSSProperties = {
  margin: "10px 0 0 0",
  maxWidth: 760,
  color: "rgba(236,254,255,0.86)",
  fontSize: 18,
  lineHeight: 1.65,
};

const heroTopControlsStyle: CSSProperties = {
  display: "flex",
  gap: 14,
  alignItems: "center",
  flexWrap: "wrap",
};

const searchBarStyle: CSSProperties = {
  flex: 1,
  minWidth: 260,
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "14px 16px",
  borderRadius: 18,
  background: "rgba(255,255,255,0.12)",
  border: "1px solid rgba(255,255,255,0.16)",
  backdropFilter: "blur(10px)",
};

const searchInputStyle: CSSProperties = {
  flex: 1,
  border: "none",
  outline: "none",
  background: "transparent",
  color: "#ffffff",
  fontSize: 17,
};

const heroPrimaryButtonStyle: CSSProperties = {
  border: "none",
  borderRadius: 18,
  padding: "15px 20px",
  background: "#ecfeff",
  color: "#0f766e",
  fontWeight: 900,
  fontSize: 17,
};

const statsGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
  gap: 14,
};

const mainGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1.2fr 0.8fr",
  gap: 20,
  alignItems: "start",
};

const leftColumnStyle: CSSProperties = {
  display: "grid",
  gap: 20,
};

const rightColumnStyle: CSSProperties = {
  display: "grid",
  gap: 20,
};

const panelStyle: CSSProperties = {
  background: "#ffffff",
  border: "1px solid #e2e8f0",
  borderRadius: 28,
  padding: 22,
  boxShadow: "0 12px 30px rgba(15,23,42,0.05)",
};

const rightMiniPanelStyle: CSSProperties = {
  background: "linear-gradient(180deg, #ffffff 0%, #f0fdfa 100%)",
  border: "1px solid rgba(13,148,136,0.10)",
  borderRadius: 28,
  padding: 22,
  boxShadow: "0 16px 40px rgba(15,23,42,0.05)",
};

const panelHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: 14,
  flexWrap: "wrap",
};

const panelTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 24,
  fontWeight: 900,
  color: "#0f172a",
};

const panelDescStyle: CSSProperties = {
  margin: "8px 0 0 0",
  color: "#64748b",
  fontSize: 16,
  lineHeight: 1.5,
};

const secondaryButtonStyle: CSSProperties = {
  border: "1px solid rgba(15,23,42,0.08)",
  borderRadius: 14,
  padding: "12px 16px",
  background: "#ffffff",
  color: "#0f172a",
  fontWeight: 800,
  cursor: "pointer",
};

const primaryButtonStyle: CSSProperties = {
  border: "none",
  borderRadius: 14,
  padding: "12px 16px",
  background: "#0d9488",
  color: "#ffffff",
  fontWeight: 800,
  cursor: "pointer",
};

const selectedButtonStyle: CSSProperties = {
  border: "none",
  borderRadius: 14,
  padding: "12px 16px",
  background: "#0f172a",
  color: "#ffffff",
  fontWeight: 800,
  cursor: "pointer",
};

const dangerButtonStyle: CSSProperties = {
  border: "none",
  borderRadius: 14,
  padding: "12px 16px",
  background: "#dc2626",
  color: "#ffffff",
  fontWeight: 800,
  cursor: "pointer",
};

const fileCardStyle: CSSProperties = {
  borderRadius: 22,
  padding: 18,
  background: "linear-gradient(180deg, #ffffff 0%, #fcfffe 100%)",
};

const fileCardTopStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: 12,
  alignItems: "flex-start",
  flexWrap: "wrap",
};

const fileNameStyle: CSSProperties = {
  fontSize: 18,
  fontWeight: 900,
  color: "#0f172a",
  wordBreak: "break-word",
};

const fileMetaStyle: CSSProperties = {
  marginTop: 6,
  fontSize: 13,
  color: "#64748b",
};

const fileStatsRowStyle: CSSProperties = {
  marginTop: 16,
  display: "grid",
  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
  gap: 12,
};

const miniDataStyle: CSSProperties = {
  borderRadius: 16,
  background: "#f8fafc",
  padding: 12,
  border: "1px solid #eef2f7",
};

const miniDataLabelStyle: CSSProperties = {
  fontSize: 13,
  color: "#64748b",
  fontWeight: 700,
};

const miniDataValueStyle: CSSProperties = {
  marginTop: 8,
  fontSize: 16,
  color: "#0f172a",
  fontWeight: 800,
  wordBreak: "break-word",
};

const fileActionsStyle: CSSProperties = {
  marginTop: 16,
  display: "flex",
  gap: 10,
  flexWrap: "wrap",
};

const tableWrapStyle: CSSProperties = {
  marginTop: 18,
  overflowX: "auto",
  borderRadius: 20,
  border: "1px solid #eef2f7",
};

const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  background: "#ffffff",
};

const thStyle: CSSProperties = {
  textAlign: "left",
  padding: "14px 16px",
  background: "#f8fafc",
  color: "#475569",
  borderBottom: "1px solid #e2e8f0",
  fontSize: 15,
  fontWeight: 800,
  whiteSpace: "nowrap",
};

const tdStyle: CSSProperties = {
  padding: "14px 16px",
  color: "#0f172a",
  borderBottom: "1px solid #f1f5f9",
  fontSize: 16,
  verticalAlign: "middle",
};

const leadsPaginationRowStyle: CSSProperties = {
  marginTop: 20,
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 14,
  flexWrap: "wrap",
};

const leadsPaginationLabelStyle: CSSProperties = {
  fontSize: 15,
  fontWeight: 700,
  color: "#64748b",
};

const leadsPaginationButtonStyle: CSSProperties = {
  border: "1px solid rgba(15,23,42,0.08)",
  borderRadius: 14,
  padding: "10px 18px",
  background: "#ffffff",
  color: "#0f172a",
  fontWeight: 800,
  fontSize: 16,
  cursor: "pointer",
};

const leadsPaginationButtonDisabledStyle: CSSProperties = {
  opacity: 0.4,
  cursor: "not-allowed",
};

const composeTopGridStyle: CSSProperties = {
  marginTop: 16,
  display: "grid",
  gridTemplateColumns: "1fr",
  gap: 12,
};

const templatePickerWrapStyle: CSSProperties = {
  marginTop: 18,
  display: "flex",
  alignItems: "flex-end",
  gap: 12,
  flexWrap: "wrap",
};

const templateSelectStyle: CSSProperties = {
  width: "100%",
  borderRadius: 16,
  border: "1px solid #dbe3ed",
  padding: "14px 16px",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: 17,
  outline: "none",
};

const manageTemplatesLinkStyle: CSSProperties = {
  borderRadius: 16,
  border: "1px solid #dbe3ed",
  padding: "14px 16px",
  background: "#f0fdfa",
  color: "#0f766e",
  fontWeight: 800,
  fontSize: 16,
  textDecoration: "none",
  whiteSpace: "nowrap",
};

const infoPanelStyle: CSSProperties = {
  borderRadius: 18,
  background: "linear-gradient(180deg, #ffffff 0%, #f8fafc 100%)",
  padding: 16,
  border: "1px solid #eef2f7",
};

const infoPanelLabelStyle: CSSProperties = {
  color: "#64748b",
  fontSize: 13,
  fontWeight: 800,
};

const infoPanelValueStyle: CSSProperties = {
  marginTop: 10,
  color: "#0f172a",
  fontSize: 18,
  fontWeight: 900,
  wordBreak: "break-word",
};

const fieldLabelStyle: CSSProperties = {
  display: "block",
  marginBottom: 8,
  color: "#334155",
  fontSize: 15,
  fontWeight: 800,
};

const fieldInputStyle: CSSProperties = {
  width: "100%",
  borderRadius: 16,
  border: "1px solid #dbe3ed",
  padding: "14px 16px",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: 17,
  outline: "none",
};

const fieldTextareaStyle: CSSProperties = {
  width: "100%",
  borderRadius: 18,
  border: "1px solid #dbe3ed",
  padding: "14px 16px",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: 17,
  resize: "vertical",
  outline: "none",
  minHeight: 180,
};

const messageHintStyle: CSSProperties = {
  marginTop: 12,
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  color: "#64748b",
  fontSize: 15,
};

const followUpCardStyle: CSSProperties = {
  marginTop: 18,
  borderRadius: 20,
  border: "1px solid #dbe3ed",
  background: "linear-gradient(180deg, #f8fafc 0%, #ffffff 100%)",
  padding: 18,
};

const followUpCheckboxRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 12,
  cursor: "pointer",
};

const followUpCheckboxStyle: CSSProperties = {
  width: 20,
  height: 20,
  marginTop: 2,
  accentColor: "#0d9488",
  cursor: "pointer",
  flexShrink: 0,
};

const followUpCheckboxTitleStyle: CSSProperties = {
  color: "#0f172a",
  fontSize: 17,
  fontWeight: 800,
};

const followUpCheckboxSubStyle: CSSProperties = {
  marginTop: 4,
  color: "#64748b",
  fontSize: 15,
  lineHeight: 1.5,
};

const followUpBodyStyle: CSSProperties = {
  marginTop: 16,
  paddingTop: 16,
  borderTop: "1px dashed #dbe3ed",
  animation: "followUpDropIn 0.18s ease-out",
};

const followUpHourOptionsStyle: CSSProperties = {
  display: "flex",
  gap: 10,
  flexWrap: "wrap",
};

const followUpHourChipStyle: CSSProperties = {
  border: "1px solid #dbe3ed",
  borderRadius: 999,
  padding: "10px 16px",
  background: "#ffffff",
  color: "#334155",
  fontWeight: 800,
  fontSize: 15,
  cursor: "pointer",
};

const followUpHourChipActiveStyle: CSSProperties = {
  border: "1px solid #0d9488",
  background: "#0d9488",
  color: "#ffffff",
  boxShadow: "0 10px 20px rgba(13,148,136,0.25)",
};

const sendActionWrapStyle: CSSProperties = {
  marginTop: 18,
  display: "grid",
  gap: 12,
};

const sendButtonStyle: CSSProperties = {
  width: "100%",
  border: "none",
  borderRadius: 18,
  padding: "16px 18px",
  background: "linear-gradient(135deg, #0f766e 0%, #0d9488 100%)",
  color: "#ffffff",
  fontWeight: 900,
  fontSize: 18,
  boxShadow: "0 18px 35px rgba(13,148,136,0.24)",
};

const sendHelpTextStyle: CSSProperties = {
  color: "#475569",
  fontSize: 15,
  lineHeight: 1.5,
  wordBreak: "break-word",
};

const sendProgressCardStyle: CSSProperties = {
  borderRadius: 14,
  border: "1px solid #cdeee7",
  background: "#f0fbf8",
  padding: "14px 16px",
  display: "grid",
  gap: 10,
};

const sendProgressTopRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
};

const sendProgressTitleStyle: CSSProperties = {
  fontSize: 15,
  fontWeight: 800,
  color: "#0f766e",
};

const sendProgressCountStyle: CSSProperties = {
  fontSize: 15,
  fontWeight: 700,
  color: "#0f172a",
  fontFamily: "'IBM Plex Mono', monospace",
};

const sendProgressTrackStyle: CSSProperties = {
  height: 8,
  borderRadius: 999,
  background: "#d7ede8",
  overflow: "hidden",
};

const sendProgressFillStyle: CSSProperties = {
  height: "100%",
  borderRadius: 999,
  background: "linear-gradient(90deg, #0f766e 0%, #14b8a6 100%)",
  transition: "width 0.3s ease",
};

const sendProgressWarningStyle: CSSProperties = {
  fontSize: 14,
  color: "#b45309",
  lineHeight: 1.5,
};

const sendOverlayBackdropStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 9999,
  background: "rgba(4, 20, 18, 0.72)",
  backdropFilter: "blur(3px)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 20,
};

const sendOverlayCardStyle: CSSProperties = {
  width: "100%",
  maxWidth: 420,
  borderRadius: 24,
  padding: "36px 32px",
  background: "#ffffff",
  boxShadow: "0 30px 80px rgba(0,0,0,0.35)",
  textAlign: "center",
};

const sendOverlaySpinnerStyle: CSSProperties = {
  width: 40,
  height: 40,
  margin: "0 auto",
  borderRadius: "50%",
  border: "4px solid rgba(15,118,110,0.15)",
  borderTop: "4px solid #0f766e",
  animation: "spin 1s linear infinite",
};

const sendOverlayTitleStyle: CSSProperties = {
  marginTop: 20,
  fontSize: 19,
  fontWeight: 800,
  color: "#0f172a",
};

const sendOverlaySubtitleStyle: CSSProperties = {
  marginTop: 6,
  fontSize: 16,
  fontWeight: 700,
  color: "#0f766e",
  fontFamily: "'IBM Plex Mono', monospace",
};

const sendOverlayTrackStyle: CSSProperties = {
  marginTop: 18,
  height: 10,
  borderRadius: 999,
  background: "#e5f3f0",
  overflow: "hidden",
};

const sendOverlayFillStyle: CSSProperties = {
  height: "100%",
  borderRadius: 999,
  background: "linear-gradient(90deg, #0f766e 0%, #14b8a6 100%)",
  transition: "width 0.3s ease",
};

const sendOverlayWarningStyle: CSSProperties = {
  marginTop: 18,
  fontSize: 14,
  color: "#b45309",
  lineHeight: 1.6,
  background: "rgba(180, 83, 9, 0.08)",
  borderRadius: 12,
  padding: "10px 14px",
};

const miniPanelTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 20,
  fontWeight: 900,
  color: "#0f172a",
};

const guideListStyle: CSSProperties = {
  marginTop: 16,
  display: "grid",
  gap: 12,
};

const guideItemStyle: CSSProperties = {
  display: "flex",
  gap: 12,
  alignItems: "flex-start",
};

const guideNumberStyle: CSSProperties = {
  width: 30,
  height: 30,
  borderRadius: "50%",
  display: "grid",
  placeItems: "center",
  background: "#ccfbf1",
  color: "#115e59",
  fontWeight: 900,
  fontSize: 16,
  flexShrink: 0,
};

const guideTextStyle: CSSProperties = {
  color: "#334155",
  fontSize: 16,
  lineHeight: 1.6,
  fontWeight: 600,
};

const emptyStateStyle: CSSProperties = {
  marginTop: 18,
  borderRadius: 22,
  padding: "34px 18px",
  background: "#f8fafc",
  border: "1px dashed #cbd5e1",
  display: "grid",
  justifyItems: "center",
  gap: 10,
  textAlign: "center",
};

const emptyStateIconStyle: CSSProperties = {
  width: 34,
  height: 34,
  borderRadius: "50%",
  display: "grid",
  placeItems: "center",
  background: "#e2e8f0",
  color: "#475569",
  fontWeight: 900,
};

const inlineSearchInputStyle: CSSProperties = {
  minWidth: 190,
  borderRadius: 14,
  border: "1px solid #dbe3ed",
  padding: "12px 14px",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: 16,
  outline: "none",
};

const comingSoonOverlayStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 9998,
  background: "rgba(3, 7, 18, 0.52)",
  backdropFilter: "blur(8px)",
  display: "grid",
  placeItems: "center",
  padding: 24,
};

const comingSoonCardStyle: CSSProperties = {
  width: "100%",
  maxWidth: 440,
  borderRadius: 30,
  padding: "34px 28px",
  background: "linear-gradient(135deg, #0f2027 0%, #134e4a 100%)",
  boxShadow: "0 30px 100px rgba(2, 8, 23, 0.45)",
  border: "1px solid rgba(255,255,255,0.12)",
  textAlign: "center",
};

const comingSoonIconStyle: CSSProperties = {
  width: 64,
  height: 64,
  margin: "0 auto 16px auto",
  borderRadius: "50%",
  background: "#ccfbf1",
  display: "grid",
  placeItems: "center",
  fontSize: 30,
};

const comingSoonTitleStyle: CSSProperties = {
  margin: 0,
  color: "#ffffff",
  fontSize: 24,
  fontWeight: 900,
  lineHeight: 1.15,
};

const comingSoonTextStyle: CSSProperties = {
  margin: "12px 0 0 0",
  color: "rgba(226, 232, 240, 0.92)",
  fontSize: 17,
  lineHeight: 1.6,
};

const comingSoonCloseButtonStyle: CSSProperties = {
  marginTop: 22,
  width: "100%",
  border: "none",
  borderRadius: 16,
  padding: "14px 16px",
  background: "#2dd4bf",
  color: "#022c22",
  fontSize: 17,
  fontWeight: 800,
  cursor: "pointer",
};

const busyOverlayStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 9998,
  background: "rgba(3, 7, 18, 0.52)",
  backdropFilter: "blur(8px)",
  display: "grid",
  placeItems: "center",
  padding: 24,
};

const busyCardStyle: CSSProperties = {
  width: "100%",
  maxWidth: 520,
  borderRadius: 30,
  padding: "34px 28px",
  background: "linear-gradient(135deg, #0f172a 0%, #0b2545 100%)",
  boxShadow: "0 30px 100px rgba(2, 8, 23, 0.45)",
  border: "1px solid rgba(255,255,255,0.08)",
  textAlign: "center",
};

const busySpinnerRingStyle: CSSProperties = {
  width: 96,
  height: 96,
  margin: "0 auto 20px auto",
  borderRadius: "50%",
  border: "8px solid rgba(255,255,255,0.12)",
  borderTop: "8px solid #2dd4bf",
  animation: "spin 1s linear infinite",
  display: "grid",
  placeItems: "center",
};

const busySpinnerInnerStyle: CSSProperties = {
  width: 24,
  height: 24,
  borderRadius: "50%",
  background: "#2dd4bf",
  animation: "pulseScale 1.2s ease-in-out infinite",
};

const busyTitleStyle: CSSProperties = {
  margin: 0,
  color: "#ffffff",
  fontSize: 28,
  fontWeight: 900,
  lineHeight: 1.15,
};

const busyTextStyle: CSSProperties = {
  margin: "12px 0 0 0",
  color: "rgba(226, 232, 240, 0.92)",
  fontSize: 17,
  lineHeight: 1.7,
};

const toastStyle: CSSProperties = {
  position: "fixed",
  top: 24,
  right: 24,
  zIndex: 9999,
  width: "min(560px, calc(100vw - 32px))",
  borderRadius: 26,
  padding: "18px 18px",
  display: "flex",
  alignItems: "flex-start",
  gap: 14,
  boxShadow: "0 30px 80px rgba(2, 8, 23, 0.32)",
  animation: "toastIn 0.28s ease-out",
  border: "1px solid rgba(255,255,255,0.08)",
};

const toastSuccessStyle: CSSProperties = {
  background: "linear-gradient(135deg, #052e2b 0%, #065f46 100%)",
  color: "#ffffff",
};

const toastErrorStyle: CSSProperties = {
  background: "linear-gradient(135deg, #3f0d0d 0%, #991b1b 100%)",
  color: "#ffffff",
};

const toastInfoStyle: CSSProperties = {
  background: "linear-gradient(135deg, #0f172a 0%, #0b2545 100%)",
  color: "#ffffff",
};

const toastDotStyle: CSSProperties = {
  width: 18,
  height: 18,
  borderRadius: "50%",
  flexShrink: 0,
  marginTop: 4,
};

const toastTitleStyle: CSSProperties = {
  fontSize: 18,
  fontWeight: 900,
  lineHeight: 1.2,
};

const toastMessageStyle: CSSProperties = {
  marginTop: 6,
  fontSize: 17,
  lineHeight: 1.6,
  color: "rgba(255,255,255,0.95)",
};

const toastCloseStyle: CSSProperties = {
  border: "none",
  background: "transparent",
  color: "#ffffff",
  fontSize: 24,
  lineHeight: 1,
  cursor: "pointer",
  opacity: 0.85,
};

const singleSendCardStyle: CSSProperties = {
  marginTop: 20,
  borderRadius: 24,
  padding: 24,
  background: "linear-gradient(180deg, #ffffff 0%, #f8fafc 100%)",
  border: "1px solid #e2e8f0",
  boxShadow: "0 12px 30px rgba(15, 23, 42, 0.06)",
};

const singleSendTitleStyle: CSSProperties = {
  margin: 0,
  color: "#0f172a",
  fontSize: 24,
  fontWeight: 900,
  lineHeight: 1.1,
};

const singleSendTextStyle: CSSProperties = {
  margin: "10px 0 0 0",
  color: "#64748b",
  fontSize: 17,
  lineHeight: 1.6,
  maxWidth: 520,
};

const singleSendInputStyle: CSSProperties = {
  width: "100%",
  borderRadius: 16,
  border: "1px solid #dbe3ed",
  padding: "16px 16px",
  background: "#ffffff",
  color: "#0f172a",
  fontSize: 17,
  outline: "none",
  boxShadow: "none",
};

const singleSendButtonStyle: CSSProperties = {
  width: "100%",
  border: "none",
  borderRadius: 18,
  padding: "16px 18px",
  background: "linear-gradient(135deg, #0f766e 0%, #0d9488 100%)",
  color: "#ffffff",
  fontWeight: 900,
  fontSize: 17,
  boxShadow: "0 18px 35px rgba(13,148,136,0.20)",
};
